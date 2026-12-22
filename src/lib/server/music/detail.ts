/**
 * The music detail pages, one loader per entity with two providers behind it.
 *
 * A tile can come from two places: MusicBrainz (the library's identity - an
 * MBID, a tracklist, a person's discography) or Deezer (everything Discover
 * browses). They are not interchangeable: MusicBrainz allows one request per
 * second, so a Deezer tile that resolved through it cost 2.8–3.4 s per click,
 * measured. So the loader answers with the provider the tile came from, and
 * maps both onto one page shape - the pages render a view model, not a
 * provider's payload.
 *
 * Identity stays lazy: a Deezer page carries no MBID, and the one action that
 * needs it (adding to the library) resolves it then, behind a spinner.
 */

import { error } from '@sveltejs/kit';
import { and, eq, sql } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { albums, artists } from '#lib/server/db/schema.js';
import { musicBrainz, pickPrimaryRelease } from './musicbrainz.js';
import { musicAlbumService } from './MusicAlbumService.js';
import {
	deezer,
	pickImage,
	type DeezerAlbum,
	type DeezerArtist
} from '#lib/server/catalog/deezerApi.js';
import { cachedByKey } from './pageCache.js';
import { deriveFeaturedArtists } from '#lib/components/music/music-card.js';
import { coreTitle, normalizeBarcode, normalizeForMatch } from './track-matching.js';
import type { MusicRelease } from './types.js';

export const MBID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEEZER_ID_RE = /^deezer-(album|artist)-(\d+)$/;

export type MusicProvider = 'musicbrainz' | 'deezer';

export interface MusicPageArtistRef {
	mbid: string | null;
	deezerId: number | null;
	name: string;
}

export interface MusicAlbumPageData {
	provider: MusicProvider;
	group: {
		mbid: string | null;
		deezerId: number | null;
		title: string;
		primaryType: string | null;
		secondaryTypes: string[];
		firstReleaseDate: string | null;
		year: number | null;
		artist: MusicPageArtistRef;
		genres: string[];
	};
	release: {
		labelName: string | null;
		catalogNumber: string | null;
		barcode: string | null;
		country: string | null;
		status: string | null;
		year: number | null;
		mediaCount: number;
		trackCount: number;
		duration: number;
		tracks: Array<{
			title: string;
			artistCredit: string | null;
			discNumber: number;
			trackNumber: number | null;
			duration: number | null;
			/** Deezer's 30s preview clip; null on a MusicBrainz page, which has none. */
			previewUrl: string | null;
			/** Deezer's own explicit-lyrics flag; null on a MusicBrainz page. */
			explicit: boolean | null;
		}>;
	} | null;
	libraryAlbumId: string | null;
	/** The stored album's file state; null when the album is not in the library. */
	libraryAlbumHasFile: boolean | null;
	featured: string[];
	/** Deezer's own credited role per featured name; empty on a MusicBrainz page. */
	featuredRoles: Record<string, string>;
	/** Deezer's fan count; null on a MusicBrainz page, which has no such number. */
	fans: number | null;
	/** Provider artwork. Null on a MusicBrainz album: the page falls back to
	 *  the Cover Art Archive url it derives from the MBID. */
	artworkUrl: string | null;
	/** The album artist's Deezer "related artists", top few; empty on a
	 *  MusicBrainz page for the same reason {@link MusicArtistPageData.similarArtists} is. */
	similarArtists: MusicSimilarArtist[];
}

export interface MusicArtistReleaseGroup {
	mbid: string | null;
	deezerId: number | null;
	title: string;
	primaryType: string | null;
	secondaryTypes: string[];
	year: number | null;
	artworkUrl: string | null;
	/** Already in the library - matched by MBID on a MusicBrainz row, by title
	 *  on a Deezer row (which carries no MBID of its own until added). */
	inLibrary: boolean;
}

export interface MusicSimilarArtist {
	deezerId: number;
	name: string;
	imageUrl: string | null;
}

export interface MusicArtistPageData {
	provider: MusicProvider;
	artist: {
		mbid: string | null;
		deezerId: number | null;
		name: string;
		disambiguation: string | null;
		type: string | null;
		country: string | null;
		genres: string[];
	};
	releaseGroups: MusicArtistReleaseGroup[];
	artworkUrl: string | null;
	/** Deezer's own "related artists"; empty on a MusicBrainz page, which has
	 *  no such relation and no honest way to find one without guessing by name. */
	similarArtists: MusicSimilarArtist[];
	/** Deezer's fan count; null on a MusicBrainz page, which has no such number. */
	fans: number | null;
	/** The stored artist row, when every release this page shows is already in
	 *  the library - matched by MBID on a MusicBrainz page, by name on a Deezer
	 *  one (which carries no MBID until it is added). Null otherwise, even if
	 *  some releases are already there: "Add discography" still has work to do. */
	libraryArtistId: string | null;
}

function yearOf(date: string | undefined | null): number | null {
	if (!date) return null;
	const year = Number(date.slice(0, 4));
	return Number.isFinite(year) && year > 0 ? year : null;
}

/** Deezer's own type vocabulary, mapped onto the MusicBrainz one the cards read. */
export function deezerPrimaryType(album: DeezerAlbum): string {
	const type = album.record_type;
	if (type === 'single' || type === 'ep') return type === 'ep' ? 'EP' : 'Single';
	if (type === 'compile') return 'Compilation';
	return 'Album';
}

/**
 * A library album with this same barcode, regardless of title/artist text -
 * the one exact identifier Deezer and MusicBrainz both carry for the same
 * physical/digital release. Scans every stored barcode because SQLite has no
 * regex to normalize one in the query itself; the title/artist match below
 * is the one with an index, so this is only ever the fallback.
 */
async function findStoredAlbumByBarcode(
	barcode: string
): Promise<{ id: string; hasFile: boolean | null } | null> {
	try {
		const rows = await db
			.select({ id: albums.id, hasFile: albums.hasFile, barcode: albums.barcode })
			.from(albums)
			.where(sql`${albums.barcode} is not null`);
		const match = rows.find((row) => normalizeBarcode(row.barcode) === barcode);
		return match ? { id: match.id, hasFile: match.hasFile } : null;
	} catch {
		return null;
	}
}

/**
 * A library album already in the collection, found without an MBID.
 *
 * Deezer ids and MusicBrainz ids have no relation, so the primary bridge is
 * the pair a person sees: the album's title and its credited artist. Exact
 * (case-insensitive) on both, so a deluxe edition is not mistaken for the
 * album it extends. A barcode match is a safe fallback when that text
 * comparison misses - punctuation/quote-style drift between the two
 * providers' titles ("Taylor's Version" vs "Taylor's Version") - but not a
 * replacement for it: not every stored album has one.
 */
async function findStoredAlbum(
	title: string,
	artistName: string,
	barcode?: string | null
): Promise<{ id: string; hasFile: boolean | null } | null> {
	if (title.trim() && artistName.trim()) {
		try {
			const rows = await db
				.select({ id: albums.id, hasFile: albums.hasFile })
				.from(albums)
				.innerJoin(artists, eq(albums.artistId, artists.id))
				.where(
					and(
						sql`lower(${albums.title}) = ${title.trim().toLowerCase()}`,
						sql`lower(${artists.name}) = ${artistName.trim().toLowerCase()}`
					)
				)
				.limit(1);
			if (rows[0]) return rows[0];
		} catch {
			// Fall through to the barcode match below.
		}
	}
	const normalizedBarcode = normalizeBarcode(barcode);
	return normalizedBarcode ? findStoredAlbumByBarcode(normalizedBarcode) : null;
}

/**
 * Every stored album's title (lowercased) and barcode for one artist - the
 * bridge a Deezer discography needs to know "already in the library" without
 * an MBID of its own, one query for the whole page rather than one per row.
 * Barcode is the fallback for a title that drifted between providers
 * (punctuation, subtitle, quote style), same as the single-album page's own
 * reconciliation.
 */
async function findStoredAlbumIdentifiers(
	artistName: string
): Promise<{ titles: Set<string>; barcodes: Set<string> }> {
	if (!artistName.trim()) return { titles: new Set(), barcodes: new Set() };
	try {
		const rows = await db
			.select({ title: albums.title, barcode: albums.barcode })
			.from(albums)
			.innerJoin(artists, eq(albums.artistId, artists.id))
			.where(sql`lower(${artists.name}) = ${artistName.trim().toLowerCase()}`);
		return {
			titles: new Set(rows.map((row) => row.title.trim().toLowerCase())),
			barcodes: new Set(
				rows.map((row) => normalizeBarcode(row.barcode)).filter((b): b is string => b !== null)
			)
		};
	} catch {
		return { titles: new Set(), barcodes: new Set() };
	}
}

/**
 * The stored artist row for this page, found by MBID when there is one, or by
 * name for a Deezer artist (which carries no MBID of its own until added).
 */
async function findStoredArtistId(mbid: string | null, name: string): Promise<string | null> {
	try {
		const row = mbid
			? db.select({ id: artists.id }).from(artists).where(eq(artists.mbid, mbid)).get()
			: name.trim()
				? db
						.select({ id: artists.id })
						.from(artists)
						.where(sql`lower(${artists.name}) = ${name.trim().toLowerCase()}`)
						.get()
				: null;
		return row?.id ?? null;
	} catch {
		return null;
	}
}

export function mapDeezerAlbum(
	album: DeezerAlbum,
	libraryAlbumId: string | null,
	libraryAlbumHasFile: boolean | null = null,
	similarArtists: MusicSimilarArtist[] = []
): MusicAlbumPageData {
	const tracks = album.tracks?.data ?? [];
	const artistName = album.artist?.name ?? '';
	const contributors = (album.contributors ?? [])
		.map((contributor) => ({
			name: contributor.name?.trim() ?? '',
			role: contributor.role ?? null
		}))
		.filter((contributor) => contributor.name !== '' && contributor.name !== artistName);
	// Deezer's own credited role per contributor - real, not the track-credit
	// guess the MusicBrainz path falls back to. First role seen wins; a
	// contributor rarely appears twice with two different ones.
	const featuredRoles: Record<string, string> = {};
	for (const contributor of contributors) {
		if (contributor.role && !featuredRoles[contributor.name]) {
			featuredRoles[contributor.name] = contributor.role;
		}
	}
	return {
		provider: 'deezer',
		group: {
			mbid: null,
			deezerId: album.id,
			title: album.title,
			primaryType: deezerPrimaryType(album),
			secondaryTypes: [],
			firstReleaseDate: album.release_date ?? null,
			year: yearOf(album.release_date),
			artist: { mbid: null, deezerId: album.artist?.id ?? null, name: artistName },
			genres: (album.genres?.data ?? []).flatMap((genre) => (genre.name ? [genre.name] : []))
		},
		release: {
			labelName: album.label || null,
			catalogNumber: null,
			barcode: album.upc || null,
			country: null,
			status: null,
			year: yearOf(album.release_date),
			mediaCount: 1,
			trackCount: album.nb_tracks ?? tracks.length,
			duration: album.duration ?? tracks.reduce((sum, track) => sum + (track.duration ?? 0), 0),
			tracks: tracks.map((track, index) => ({
				title: track.title,
				artistCredit: track.artist?.name ?? null,
				discNumber: track.disk_number ?? 1,
				trackNumber: track.track_position ?? index + 1,
				duration: track.duration ?? null,
				previewUrl: track.preview ?? null,
				explicit: track.explicit_lyrics ?? null
			}))
		},
		libraryAlbumId,
		libraryAlbumHasFile,
		featured: [...new Set(contributors.map((contributor) => contributor.name))],
		featuredRoles,
		fans: album.fans ?? null,
		artworkUrl: pickImage(album.cover_big, album.cover_xl, album.cover_medium),
		similarArtists
	};
}

async function loadAlbumFromDeezer(id: number, rawId: string): Promise<MusicAlbumPageData> {
	return cachedByKey(`album:${rawId}`, async () => {
		const album = await deezer.album(id);
		if (!album) throw error(404, 'Album not found on Deezer');
		const [stored, related] = await Promise.all([
			findStoredAlbum(album.title, album.artist?.name ?? '', album.upc ?? null),
			album.artist?.id ? deezer.artistRelated(album.artist.id, 5) : Promise.resolve([])
		]);
		const similarArtists = related.map((rel) => ({
			deezerId: rel.id,
			name: rel.name,
			imageUrl: pickImage(rel.picture_big, rel.picture_xl, rel.picture_medium)
		}));
		return mapDeezerAlbum(album, stored?.id ?? null, stored?.hasFile ?? null, similarArtists);
	});
}

export interface DeezerAlbumSupplement {
	/** Deezer's fan count; the one fact MusicBrainz has no equivalent of. */
	fans: number | null;
	/** Deezer's own "related artists", top few. */
	similarArtists: MusicSimilarArtist[];
	labelName: string | null;
	firstReleaseDate: string | null;
	/** Deezer's UPC - the same fact a MusicBrainz release calls its barcode. */
	barcode: string | null;
}

/**
 * Deezer's own album id for a MusicBrainz-sourced album, found by searching
 * Deezer for the artist+title and keeping the first hit whose normalized
 * title and artist both agree. A MusicBrainz-matched album never stored a
 * Deezer id at add-time, so supplementing it has to find one first instead
 * of reading it back like a chart match can.
 */
export async function findDeezerAlbumId(
	artistName: string,
	albumTitle: string
): Promise<number | null> {
	return cachedByKey(
		`album-match:${normalizeForMatch(artistName)}:${normalizeForMatch(albumTitle)}`,
		async () => {
			try {
				const wantedArtist = normalizeForMatch(artistName);
				const wantedTitle = coreTitle(albumTitle);
				const hits = await deezer.search<DeezerAlbum>('album', `${artistName} ${albumTitle}`, 10);
				const match = hits.find(
					(hit) =>
						coreTitle(hit.title ?? '') === wantedTitle &&
						normalizeForMatch(hit.artist?.name ?? '') === wantedArtist
				);
				return match?.id ?? null;
			} catch {
				return null;
			}
		}
	);
}

/**
 * Deezer's own artist id for a library artist, found by name - the same
 * fallback {@link findDeezerAlbumId} is to an album, for when there is an
 * artist to search for but no matching edition on Deezer at all (a demo, a
 * bootleg, anything MusicBrainz lists that Deezer never carried).
 */
async function findDeezerArtistId(artistName: string): Promise<number | null> {
	return cachedByKey(`artist-match:${normalizeForMatch(artistName)}`, async () => {
		try {
			const wanted = normalizeForMatch(artistName);
			const hits = await deezer.search<DeezerArtist>('artist', artistName, 5);
			const match = hits.find((hit) => normalizeForMatch(hit.name ?? '') === wanted);
			return match?.id ?? null;
		} catch {
			return null;
		}
	});
}

/**
 * Deezer's "related artists" for a library artist, found by name rather than
 * through one of their albums - an album detail page knows the artist
 * regardless of whether that particular release exists on Deezer, so this
 * never needs to wait on an album match to have something to show.
 */
export async function fetchDeezerSimilarArtists(artistName: string): Promise<MusicSimilarArtist[]> {
	return cachedByKey(`artist-similar:${normalizeForMatch(artistName)}`, async () => {
		const artistId = await findDeezerArtistId(artistName);
		if (!artistId) return [];
		try {
			const related = await deezer.artistRelated(artistId, 5);
			return related.map((rel) => ({
				deezerId: rel.id,
				name: rel.name,
				imageUrl: pickImage(rel.picture_big, rel.picture_xl, rel.picture_medium)
			}));
		} catch {
			return [];
		}
	});
}

/**
 * Live Deezer facts for a library album - fetched by the id a chart match
 * stored, or by one {@link findDeezerAlbumId} found for a MusicBrainz match.
 * The same release date/label/barcode/fans/related-artist data the
 * Deezer-sourced Discover page already shows. None of it is persisted
 * locally beyond that id, so a library page asks for it live, same as
 * Discover's own Deezer branch does.
 */
export async function fetchDeezerAlbumSupplement(
	deezerAlbumId: string | number
): Promise<DeezerAlbumSupplement | null> {
	return cachedByKey(`album-supplement:${deezerAlbumId}`, async () => {
		try {
			const album = await deezer.album(deezerAlbumId);
			if (!album) return null;
			const related = album.artist?.id ? await deezer.artistRelated(album.artist.id, 5) : [];
			return {
				fans: album.fans ?? null,
				similarArtists: related.map((rel) => ({
					deezerId: rel.id,
					name: rel.name,
					imageUrl: pickImage(rel.picture_big, rel.picture_xl, rel.picture_medium)
				})),
				labelName: album.label ?? null,
				firstReleaseDate: album.release_date ?? null,
				barcode: album.upc ?? null
			};
		} catch {
			return null;
		}
	});
}

async function loadAlbumFromMusicBrainz(mbid: string): Promise<MusicAlbumPageData> {
	return cachedByKey(`album:${mbid}`, async () => {
		// Group and editions arrive together, so the page costs two gated lookups
		// instead of three: the primary edition, then its tracklist.
		let group: Awaited<ReturnType<typeof musicBrainz.getReleaseGroupWithReleases>>['group'];
		let release: MusicRelease | null = null;
		try {
			const found = await musicBrainz.getReleaseGroupWithReleases(mbid);
			group = found.group;
			const primary = pickPrimaryRelease(found.releases);
			if (primary) release = await musicBrainz.getRelease(primary.mbid);
		} catch {
			throw error(404, 'Album not found on MusicBrainz');
		}

		const stored = await db.query.albums.findFirst({ where: eq(albums.mbid, mbid) });

		return {
			provider: 'musicbrainz',
			group: {
				mbid: group.mbid,
				deezerId: null,
				title: group.title,
				primaryType: group.primaryType ?? null,
				secondaryTypes: group.secondaryTypes ?? [],
				firstReleaseDate: group.firstReleaseDate ?? null,
				year: group.year ?? null,
				artist: { mbid: group.artist.mbid, deezerId: null, name: group.artist.name },
				genres: group.genres ?? []
			},
			release: release
				? {
						labelName: release.labelName ?? null,
						catalogNumber: release.catalogNumber ?? null,
						barcode: release.barcode ?? null,
						country: release.country ?? null,
						status: release.status ?? null,
						year: release.year ?? null,
						mediaCount: release.mediaCount,
						trackCount: release.trackCount,
						duration: release.duration,
						tracks: release.tracks.map((track) => ({
							title: track.title,
							artistCredit: track.artistCredit ?? null,
							discNumber: track.discNumber,
							trackNumber: track.trackNumber,
							duration: track.duration ?? null,
							// MusicBrainz has no preview clip or explicit-lyrics flag.
							previewUrl: null,
							explicit: null
						}))
					}
				: null,
			libraryAlbumId: stored?.id ?? null,
			libraryAlbumHasFile: stored?.hasFile ?? null,
			featured: deriveFeaturedArtists(
				(release?.tracks ?? []).map((track) => track.artistCredit ?? null),
				group.artist.name
			),
			// MusicBrainz has no contributor-role or fan-count data.
			featuredRoles: {},
			fans: null,
			artworkUrl: null,
			// No MusicBrainz equivalent of Deezer's related-artist relation.
			similarArtists: []
		} satisfies MusicAlbumPageData;
	});
}

/** `/discover/music/<id>`: an MBID, or `deezer-album-<id>` from a browse row. */
export async function loadAlbumPage(id: string): Promise<MusicAlbumPageData> {
	const deezerId = DEEZER_ID_RE.exec(id);
	if (deezerId) {
		if (deezerId[1] !== 'album') throw error(404, 'Not an album id');
		return loadAlbumFromDeezer(Number(deezerId[2]), id);
	}
	if (!MBID_RE.test(id)) throw error(400, 'Invalid album id');
	return loadAlbumFromMusicBrainz(id);
}

async function loadArtistFromDeezer(id: number, rawId: string): Promise<MusicArtistPageData> {
	return cachedByKey(`artist:${rawId}`, async () => {
		const artist = await deezer.artist(id);
		if (!artist) throw error(404, 'Artist not found on Deezer');
		// Discography, related artists, genre names and the header arrive from
		// four independent endpoints - fetched together, not one after another.
		// `genres()` is cached a day at a time and shared across every artist
		// page, so this rarely costs a real request. The stored-album lookup
		// is one local query, not a per-row one.
		const [albums, related, genreList, storedAlbums, libraryArtistId] = await Promise.all([
			deezer.artistAlbums(id, 100),
			deezer.artistRelated(id, 20),
			deezer.genres(),
			findStoredAlbumIdentifiers(artist.name),
			findStoredArtistId(null, artist.name)
		]);
		const albumInLibrary = (album: (typeof albums)[number]) => {
			if (storedAlbums.titles.has(album.title.trim().toLowerCase())) return true;
			const barcode = normalizeBarcode(album.upc);
			return barcode !== null && storedAlbums.barcodes.has(barcode);
		};
		const genreNameById = new Map(genreList.map((genre) => [genre.id, genre.name]));
		// Deezer's artist object carries no genre of its own; the closest honest
		// substitute is what its own discography is tagged with.
		const genreIds = [
			...new Set(albums.map((album) => album.genre_id).filter(Boolean))
		] as number[];
		const genres = genreIds
			.map((genreId) => genreNameById.get(genreId))
			.filter(Boolean) as string[];
		return {
			provider: 'deezer',
			artist: {
				mbid: null,
				deezerId: artist.id,
				name: artist.name,
				disambiguation: artist.nb_album ? `${artist.nb_album} releases` : null,
				type: null,
				country: null,
				genres
			},
			releaseGroups: albums.map((album) => ({
				mbid: null,
				deezerId: album.id,
				title: album.title,
				primaryType: deezerPrimaryType(album),
				secondaryTypes: [],
				year: yearOf(album.release_date),
				artworkUrl: pickImage(album.cover_big, album.cover_medium),
				inLibrary: albumInLibrary(album)
			})),
			artworkUrl: pickImage(artist.picture_big, artist.picture_xl, artist.picture_medium),
			similarArtists: related.map((rel) => ({
				deezerId: rel.id,
				name: rel.name,
				imageUrl: pickImage(rel.picture_big, rel.picture_xl, rel.picture_medium)
			})),
			fans: artist.nb_fan ?? null,
			libraryArtistId
		} satisfies MusicArtistPageData;
	});
}

async function loadArtistFromMusicBrainz(mbid: string): Promise<MusicArtistPageData> {
	return cachedByKey(`artist:${mbid}`, async () => {
		let artist;
		try {
			artist = await musicBrainz.getArtist(mbid);
		} catch {
			throw error(404, 'Artist not found on MusicBrainz');
		}

		// One page of 100 release groups covers any realistic discography the page
		// needs; deeper browsing belongs to the add-artist flow, not this page.
		let releaseGroups: Awaited<
			ReturnType<typeof musicBrainz.getArtistReleaseGroups>
		>['releaseGroups'] = [];
		try {
			({ releaseGroups } = await musicBrainz.getArtistReleaseGroups(
				mbid,
				{ mbid, name: artist.name },
				{ limit: 100 }
			));
		} catch {
			// The page still shows the artist header.
		}

		const storedMbids = musicAlbumService.existingReleaseGroupMbids();
		const libraryArtistId = await findStoredArtistId(mbid, artist.name);

		return {
			provider: 'musicbrainz',
			artist: {
				mbid,
				deezerId: null,
				name: artist.name,
				disambiguation: artist.disambiguation ?? null,
				type: artist.type ?? null,
				country: artist.country ?? null,
				genres: artist.genres ?? []
			},
			releaseGroups: releaseGroups.map((group) => ({
				mbid: group.mbid,
				deezerId: null,
				title: group.title,
				primaryType: group.primaryType ?? null,
				secondaryTypes: group.secondaryTypes ?? [],
				year: group.year ?? null,
				artworkUrl: null,
				inLibrary: storedMbids.has(group.mbid)
			})),
			artworkUrl: null,
			// MusicBrainz has no "similar artist" relation, and matching one by
			// name alone would carry the same mismatch risk already ruled out
			// for the bio idea - an honest gap, not a bug.
			similarArtists: [],
			// MusicBrainz has no fan-count data.
			fans: null,
			libraryArtistId
		} satisfies MusicArtistPageData;
	});
}

/** `/discover/music/artist/<id>`: an MBID, or `deezer-artist-<id>`. */
export async function loadArtistPage(id: string): Promise<MusicArtistPageData> {
	const deezerId = DEEZER_ID_RE.exec(id);
	if (deezerId) {
		if (deezerId[1] !== 'artist') throw error(404, 'Not an artist id');
		return loadArtistFromDeezer(Number(deezerId[2]), id);
	}
	if (!MBID_RE.test(id)) throw error(400, 'Invalid artist id');
	return loadArtistFromMusicBrainz(id);
}

/** The page an album row opens: an MBID when one exists, else its Deezer id. */
export function albumPageHref(ref: {
	mbid?: string | null;
	deezerId?: number | null;
}): string | null {
	if (ref.mbid) return `/discover/music/${ref.mbid}`;
	if (typeof ref.deezerId === 'number') return `/discover/music/deezer-album-${ref.deezerId}`;
	return null;
}

/** The page an artist row opens: an MBID when one exists, else its Deezer id. */
export function artistPageHref(ref: {
	mbid?: string | null;
	deezerId?: number | null;
}): string | null {
	if (ref.mbid) return `/discover/music/artist/${ref.mbid}`;
	if (typeof ref.deezerId === 'number')
		return `/discover/music/artist/deezer-artist-${ref.deezerId}`;
	return null;
}
