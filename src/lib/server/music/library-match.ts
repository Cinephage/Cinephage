/**
 * Matching a folder's parsed artist/album name against the music library, for
 * the manual importer's detect step.
 *
 * Name-only, no network: the library pass always outranks a fresh search, so
 * it runs first and short-circuits the Deezer-backed catalog fallback in
 * `searchCatalogAlbum` below whenever an album the library already knows
 * about accounts for the folder.
 */
import { eq } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { albums, artists } from '#lib/server/db/schema.js';
import { normalizeForMatch } from './track-matching.js';
import { searchMusic, titleRelevance } from '#lib/server/catalog/deezerSearch.js';
import { deezer } from '#lib/server/catalog/deezerApi.js';
import { musicArtistService } from './MusicArtistService.js';
import { musicBrainz } from './musicbrainz.js';
import { createChildLogger } from '#lib/logging/index.js';
import { addOneMusicAlbum, resolveMusicLibraryTarget } from './addAlbum.js';
import type {
	MusicMatchId,
	MusicLibraryId,
	ManualImportMatch
} from '#lib/server/library/manual-import-service.js';

const logger = createChildLogger({ module: 'MusicLibraryMatch', logDomain: 'scans' });

export interface LibraryAlbumMatch {
	albumId: string;
	albumTitle: string;
	artistId: string;
	artistName: string;
	year: number | null;
	trackCount: number | null;
	hasFile: boolean;
	confidence: number;
}

export interface LibraryArtistMatch {
	artistId: string;
	artistName: string;
	confidence: number;
}

/** Match a folder's parsed artist/album name against the library, by normalized name. */
export function matchLibraryAlbum(
	artistName: string | null,
	albumName: string | null
): LibraryAlbumMatch[] {
	if (!albumName) return [];
	const albumKey = normalizeForMatch(albumName);
	if (!albumKey) return [];
	const artistKey = artistName ? normalizeForMatch(artistName) : null;

	const rows = db
		.select({
			albumId: albums.id,
			albumTitle: albums.title,
			artistId: artists.id,
			artistName: artists.name,
			year: albums.year,
			trackCount: albums.trackCount,
			hasFile: albums.hasFile
		})
		.from(albums)
		.innerJoin(artists, eq(albums.artistId, artists.id))
		.all();

	const matches: LibraryAlbumMatch[] = [];
	for (const row of rows) {
		if (normalizeForMatch(row.albumTitle) !== albumKey) continue;
		const artistAlsoMatches = artistKey ? normalizeForMatch(row.artistName) === artistKey : false;
		matches.push({
			...row,
			hasFile: Boolean(row.hasFile),
			confidence: artistAlsoMatches ? 1 : artistKey ? 0.5 : 0.75
		});
	}
	matches.sort((a, b) => b.confidence - a.confidence);
	return matches.slice(0, 5);
}

/** Match a folder's parsed artist name against the library, by normalized name. */
export function matchLibraryArtist(artistName: string | null): LibraryArtistMatch[] {
	if (!artistName) return [];
	const artistKey = normalizeForMatch(artistName);
	if (!artistKey) return [];
	const rows = db.select({ artistId: artists.id, artistName: artists.name }).from(artists).all();
	return rows
		.filter((row) => normalizeForMatch(row.artistName) === artistKey)
		.map((row) => ({ ...row, confidence: 1 }))
		.slice(0, 5);
}

export interface CatalogAlbumMatch {
	deezerAlbumId: string;
	albumTitle: string;
	artistName: string;
	year: number | null;
	confidence: number;
	coverUrl: string;
}

/**
 * The library-pass fallback: a folder for an album nobody has added yet.
 * Deezer, not MusicBrainz - it answers in a few hundred milliseconds (no
 * rate gate) and typically has a brand-new release catalogued same-day,
 * where MusicBrainz can lag by weeks. A Deezer relevance score here is
 * computed, not provider-supplied (0-100 via `titleRelevance`), and scaled
 * the same way a MusicBrainz score was: a fresh search candidate should
 * never outrank an exact library hit on the same list.
 */
export async function searchCatalogAlbum(
	artistName: string | null,
	albumName: string | null
): Promise<CatalogAlbumMatch[]> {
	if (!albumName) return [];
	// Search with both terms (helps Deezer surface the right album when it's
	// common enough to need disambiguating), but score confidence against the
	// album title alone - comparing a row's title to the combined
	// "artist album" string would deflate the score for every real match, since
	// `titleRelevance` only ever looks at the one field it's given.
	const query = `${artistName ?? ''} ${albumName}`.trim();
	const rows = await searchMusic(query).catch(() => []);
	const albumRows = rows.filter((row) => row.musicKind === 'album');

	// Deezer's search endpoint never returns a release date - only the full
	// album lookup does - so a search row's `year` is normally null. Backfill
	// only those rows with one lookup each (cached a day, so repeat searches
	// for the same album are free); a lookup failing just leaves that row's
	// year unknown, never blocks the match itself.
	const fetchedYears = new Map<string, number | null>();
	await Promise.all(
		albumRows
			.filter((row) => row.year == null)
			.map(async (row) => {
				const id = String(row.deezerId);
				const year = await deezer
					.album(id)
					.then((album) => {
						const parsed = Number(album?.release_date?.slice(0, 4));
						return Number.isFinite(parsed) ? parsed : null;
					})
					.catch(() => null);
				fetchedYears.set(id, year);
			})
	);

	return albumRows.map((row) => ({
		deezerAlbumId: String(row.deezerId),
		albumTitle: row.title,
		artistName: row.subtitle ?? '',
		year: row.year ?? fetchedYears.get(String(row.deezerId)) ?? null,
		confidence: Math.min(0.9, titleRelevance(row.title, albumName) / 100),
		coverUrl: row.imageUrl ?? ''
	}));
}

/**
 * Second catalog, asked only when Deezer has nothing. Scored below the
 * force-match threshold: a MusicBrainz title search is a suggestion for a
 * person to confirm, not evidence on its own.
 */
async function searchMusicBrainzAlbum(
	artistName: string | null,
	albumName: string | null
): Promise<ManualImportMatch[]> {
	if (!albumName) return [];
	try {
		const groups = await musicBrainz.searchReleaseGroups({
			artist: artistName ?? undefined,
			album: albumName,
			limit: 5
		});
		const wanted = normalizeForMatch(albumName);
		return groups.map((group) => ({
			musicId: { kind: 'newAlbum', releaseGroupMbid: group.mbid, artistName: group.artist.name },
			title: group.title,
			artistName: group.artist.name,
			year: group.year ?? undefined,
			mediaType: 'music',
			confidence: normalizeForMatch(group.title) === wanted ? 0.7 : 0.5,
			inLibrary: false
		}));
	} catch (error) {
		logger.warn(
			{ artistName, albumName, err: error instanceof Error ? error.message : String(error) },
			'[MusicLibraryMatch] MusicBrainz search failed'
		);
		return [];
	}
}

/**
 * A chosen match may point at a catalog identity nobody has added yet
 * (`newArtist`/`newAlbum`, from the MusicBrainz search fallback) - create
 * that row first so callers see the same `artist`/`album` shape they already
 * handle. The quality profile is left unset (inherit the library default),
 * same as adding one through the search UI with no profile picked.
 *
 * Shared by the manual-import wizard's execute step and the unmatched-files
 * linker - both resolve a user-chosen `MusicMatchId` to a real library row
 * before handing off to `MusicImportService`.
 */
export async function resolveMusicMatchId(
	musicId: MusicMatchId,
	opts: { libraryId?: string | null; rootFolderId?: string | null } = {}
): Promise<MusicLibraryId> {
	if (musicId.kind === 'artist' || musicId.kind === 'album') {
		return musicId;
	}
	if (musicId.kind === 'newArtist') {
		const artistId = musicArtistService.ensureArtist(
			{ mbid: musicId.mbid, name: musicId.name, sortName: musicId.sortName ?? null },
			opts.libraryId ?? null,
			null
		);
		return { kind: 'artist', id: artistId };
	}

	const { libraryId, rootFolderId } = await resolveMusicLibraryTarget(
		opts.libraryId ?? null,
		opts.rootFolderId ?? null
	);
	const added = await addOneMusicAlbum(
		{ releaseGroupMbid: musicId.releaseGroupMbid, deezerAlbumId: musicId.deezerAlbumId },
		{ libraryId, rootFolderId, monitored: true, searchOnAdd: false, qualityProfileId: null }
	);
	return { kind: 'album', id: added.albumId };
}

/**
 * Build a ranked list of music match candidates for an artist/album name
 * pair: the library pass first (`matchLibraryAlbum`/`matchLibraryArtist`),
 * then a Deezer catalog fallback (`searchCatalogAlbum`) for a release
 * nobody has added yet, then MusicBrainz when Deezer has nothing - the same combining logic the manual importer's
 * folder-based auto-detect uses, so a manual title search and automatic
 * folder detection produce identically shaped, identically prioritized
 * results. Sorted by confidence descending: callers (the wizard in
 * particular) auto-select `matches[0]`, so a weak match must never sit
 * ahead of a stronger one just because of which branch produced it.
 */
export async function buildMusicMatches(
	artistName: string | null,
	albumName: string | null
): Promise<ManualImportMatch[]> {
	const albumMatches = matchLibraryAlbum(artistName, albumName);
	// Nothing in the library accounts for this query - fall back to Deezer
	// so a brand-new release can still be found and imported, not just one
	// the library already knows about.
	const catalogAlbumMatches =
		albumMatches.length === 0 ? await searchCatalogAlbum(artistName, albumName) : [];
	const musicBrainzMatches =
		albumMatches.length === 0 && catalogAlbumMatches.length === 0
			? await searchMusicBrainzAlbum(artistName, albumName)
			: [];
	// An artist-only match is only useful when nothing already matched the
	// album by name AND no catalog album was found either - otherwise it is
	// just noise next to a real album candidate (the artist row having a
	// library album with the same artist name, e.g. a self-titled album,
	// does not mean *this* folder is that album).
	const artistMatches =
		albumMatches.length === 0 && catalogAlbumMatches.length === 0 && musicBrainzMatches.length === 0
			? matchLibraryArtist(artistName)
			: [];

	const matches: ManualImportMatch[] = [
		...albumMatches.map((match): ManualImportMatch => ({
			musicId: { kind: 'album', id: match.albumId },
			title: match.albumTitle,
			artistName: match.artistName,
			year: match.year ?? undefined,
			trackCount: match.trackCount ?? undefined,
			mediaType: 'music',
			confidence: match.confidence,
			inLibrary: true,
			hasFile: match.hasFile,
			coverUrl: `/api/music/albums/${match.albumId}/cover`
		})),
		...artistMatches.map((match): ManualImportMatch => ({
			musicId: { kind: 'artist', id: match.artistId },
			title: match.artistName,
			artistName: match.artistName,
			mediaType: 'music',
			// An artist match only tells the importer where the query's
			// files would go, not that this exact album is known - never
			// as confident as a real album-name match.
			confidence: match.confidence * 0.5,
			inLibrary: true
		})),
		...musicBrainzMatches,
		...catalogAlbumMatches.map((match): ManualImportMatch => ({
			musicId: {
				kind: 'newAlbum',
				deezerAlbumId: match.deezerAlbumId,
				artistName: match.artistName
			},
			title: match.albumTitle,
			artistName: match.artistName,
			year: match.year ?? undefined,
			mediaType: 'music',
			confidence: match.confidence,
			inLibrary: false,
			coverUrl: match.coverUrl
		}))
	];

	return matches.sort((a, b) => b.confidence - a.confidence);
}
