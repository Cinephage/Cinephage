/**
 * The music detail pages, one loader per entity with two providers behind it.
 *
 * A tile can come from two places: MusicBrainz (the library's identity - an
 * MBID, a tracklist, a person's discography) or Deezer (everything Discover
 * browses). They are not interchangeable the other direction either:
 * MusicBrainz allows one request per second, so resolving a tile *through*
 * MusicBrainz first costs whatever its shared rate gate is already queued up
 * to, measured at 2.8-3.4 s per click for two sequential gated calls. So the
 * loader never swaps providers - the page a tile opens always keeps asking
 * the one it came from - but a MusicBrainz page does ask Deezer, once, for
 * facts MusicBrainz has none of (fan counts, related artists, cover art) and,
 * where a confident same-title match exists, a whole second gated MusicBrainz
 * call it can skip entirely (the album tracklist). That side request never
 * waits on the gate, so it is free in the way the reverse direction is not.
 * Both providers still map onto one page shape - the pages render a view
 * model, not a provider's payload.
 *
 * Identity stays lazy: a Deezer page carries no MBID, and the one action that
 * needs it (adding to the library) resolves it then, behind a spinner.
 */

import { error } from '@sveltejs/kit';
import { musicBrainz, pickPrimaryRelease } from './musicbrainz.js';
import {
	deezer,
	pickImage,
	type DeezerAlbum,
	type DeezerArtist
} from '#lib/server/catalog/deezerApi.js';
import { cachedByKey } from './pageCache.js';
import { deriveFeaturedArtists } from '#lib/components/music/music-card.js';
import { coreTitle, normalizeForMatch } from './track-matching.js';
import { requestedAlbums } from '#lib/server/requests/music-request-match.js';
import {
	findStoredArtist,
	identityKey,
	matchStoredAlbum,
	sameReleaseKind,
	storedAlbums
} from './album-identity.js';
import type { MusicRelease } from './types.js';
import {
	allReleaseGroups,
	cacheAlbum,
	readAlbum,
	readArtist,
	writeArtist
} from './catalog-cache.js';
import { matchPlayableTracks } from './library-overlay.js';
import type { HiddenLibraries } from '#lib/server/library/visibility.js';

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
			/** The library track that plays this one in full, when there is one. */
			libraryTrackId?: string | null;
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
	/** Deezer's UPC, when its list carries one. */
	barcode?: string | null;
	/** Already in the library, under either provider's identity. */
	inLibrary: boolean;
	/** An open request covers it. */
	requested?: boolean;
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
	/** The stored artist row, matched by MBID, else by name. */
	libraryArtistId: string | null;
}

function yearOf(date: string | undefined | null): number | null {
	if (!date) return null;
	const year = Number(date.slice(0, 4));
	return Number.isFinite(year) && year > 0 ? year : null;
}

/** How long a MusicBrainz page waits on a Deezer side-lookup before giving up
 *  on it and rendering without it - well under Deezer's own ~8s per-request
 *  timeout, since this is an enrichment the page can live without, not data
 *  it depends on (unlike the MusicBrainz calls the page cannot answer at all
 *  without). The dangling request still finishes in the background and warms
 *  the cache for next time; this only stops the page from waiting on it. */
const DEEZER_ENRICHMENT_TIMEOUT_MS = 2500;

function withEnrichmentTimeout<T>(promise: Promise<T>, fallback: T): Promise<T> {
	return Promise.race([
		promise,
		new Promise<T>((resolve) => setTimeout(() => resolve(fallback), DEEZER_ENRICHMENT_TIMEOUT_MS))
	]);
}

/** Deezer's own type vocabulary, mapped onto the MusicBrainz one the cards read. */
export function deezerPrimaryType(album: DeezerAlbum): string {
	const type = album.record_type;
	if (type === 'single' || type === 'ep') return type === 'ep' ? 'EP' : 'Single';
	if (type === 'compile') return 'Compilation';
	return 'Album';
}

type MusicAlbumTrack = NonNullable<MusicAlbumPageData['release']>['tracks'][number];

/** A Deezer album's tracklist, mapped onto the shared page shape. */
function deezerTracks(album: DeezerAlbum): MusicAlbumTrack[] {
	const tracks = album.tracks?.data ?? [];
	return tracks.map((track, index) => ({
		title: track.title,
		artistCredit: track.artist?.name ?? null,
		discNumber: track.disk_number ?? 1,
		trackNumber: track.track_position ?? index + 1,
		duration: track.duration ?? null,
		previewUrl: track.preview ?? null,
		explicit: track.explicit_lyrics ?? null
	}));
}

/**
 * Deezer's own credited role per contributor - real, not the track-credit
 * guess the MusicBrainz path falls back to when it has no Deezer match. First
 * role seen wins; a contributor rarely appears twice with two different ones.
 */
function deezerContributors(
	album: DeezerAlbum,
	artistName: string
): { featured: string[]; featuredRoles: Record<string, string> } {
	const contributors = (album.contributors ?? [])
		.map((contributor) => ({
			name: contributor.name?.trim() ?? '',
			role: contributor.role ?? null
		}))
		.filter((contributor) => contributor.name !== '' && contributor.name !== artistName);
	const featuredRoles: Record<string, string> = {};
	for (const contributor of contributors) {
		if (contributor.role && !featuredRoles[contributor.name]) {
			featuredRoles[contributor.name] = contributor.role;
		}
	}
	return {
		featured: [...new Set(contributors.map((contributor) => contributor.name))],
		featuredRoles
	};
}

export function mapDeezerAlbum(
	album: DeezerAlbum,
	libraryAlbumId: string | null,
	libraryAlbumHasFile: boolean | null = null,
	similarArtists: MusicSimilarArtist[] = []
): MusicAlbumPageData {
	const tracks = deezerTracks(album);
	const artistName = album.artist?.name ?? '';
	const { featured, featuredRoles } = deezerContributors(album, artistName);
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
			tracks
		},
		libraryAlbumId,
		libraryAlbumHasFile,
		featured,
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
		const related = album.artist?.id ? await deezer.artistRelated(album.artist.id, 5) : [];
		const similarArtists = related.map((rel) => ({
			deezerId: rel.id,
			name: rel.name,
			imageUrl: pickImage(rel.picture_big, rel.picture_xl, rel.picture_medium)
		}));
		return mapDeezerAlbum(album, null, null, similarArtists);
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
	albumTitle: string,
	primaryType?: string | null
): Promise<number | null> {
	return cachedByKey(
		`album-match:${normalizeForMatch(artistName)}:${normalizeForMatch(albumTitle)}:${primaryType ?? ''}`,
		async () => {
			try {
				const wantedArtist = normalizeForMatch(artistName);
				const wantedTitle = coreTitle(albumTitle);
				const hits = await deezer.search<DeezerAlbum>('album', `${artistName} ${albumTitle}`, 10);
				const byArtist = hits.filter(
					(hit) =>
						normalizeForMatch(hit.artist?.name ?? '') === wantedArtist &&
						sameReleaseKind(primaryType, deezerPrimaryType(hit))
				);
				// The same edition first: the core title alone would let "Red" take
				// "Red (Taylor's Version)" and show its tracks.
				const match =
					byArtist.find((hit) => identityKey(hit.title ?? '') === identityKey(albumTitle)) ??
					byArtist.find((hit) => coreTitle(hit.title ?? '') === wantedTitle);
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
export async function findDeezerArtistId(artistName: string): Promise<number | null> {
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

export interface MusicArtistSupplement {
	deezerId: number | null;
	fans: number | null;
	imageUrl: string | null;
	similarArtists: MusicSimilarArtist[];
}

/**
 * Everything the artist hero pulls from Deezer in one place: the id (for the
 * external link and the artist image route to reuse without searching
 * twice), the fan count, the artist's own picture, and related artists. One
 * cached entry per artist name instead of {@link fetchDeezerSimilarArtists}'s
 * separate cache plus a second search just for fans/picture.
 */
export async function fetchDeezerArtistSupplement(
	artistName: string
): Promise<MusicArtistSupplement> {
	return cachedByKey(`artist-supplement:${normalizeForMatch(artistName)}`, async () => {
		const deezerId = await findDeezerArtistId(artistName);
		if (!deezerId) return { deezerId: null, fans: null, imageUrl: null, similarArtists: [] };
		try {
			// A wider pool than the five actually shown - the hero picks a fresh
			// random five out of this list on every page load (see the artist
			// page load) rather than always surfacing the same five names.
			const [profile, related] = await Promise.all([
				deezer.artist(deezerId),
				deezer.artistRelated(deezerId, 20)
			]);
			return {
				deezerId,
				fans: profile?.nb_fan ?? null,
				imageUrl: pickImage(profile?.picture_xl, profile?.picture_big, profile?.picture_medium),
				similarArtists: related.map((rel) => ({
					deezerId: rel.id,
					name: rel.name,
					imageUrl: pickImage(rel.picture_big, rel.picture_xl, rel.picture_medium)
				}))
			};
		} catch {
			return { deezerId, fans: null, imageUrl: null, similarArtists: [] };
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

/**
 * Deezer's own edition of a MusicBrainz album, when a confident match exists -
 * resolved the moment the title/artist are known, which is well before
 * MusicBrainz's shared rate gate would let a second request through. See
 * {@link loadAlbumFromMusicBrainz} for why that matters.
 */
async function fetchDeezerAlbumMatch(
	artistName: string,
	title: string,
	primaryType?: string | null
): Promise<DeezerAlbum | null> {
	const deezerAlbumId = await findDeezerAlbumId(artistName, title, primaryType);
	return deezerAlbumId ? deezer.album(deezerAlbumId) : null;
}

async function loadAlbumFromMusicBrainz(mbid: string): Promise<MusicAlbumPageData> {
	return cachedByKey(`album:${mbid}`, async () => {
		let group: Awaited<ReturnType<typeof musicBrainz.getReleaseGroupWithReleases>>['group'];
		let releases: Awaited<ReturnType<typeof musicBrainz.getReleaseGroupWithReleases>>['releases'];
		const cached = readAlbum(mbid);
		if (cached) {
			({ group } = cached);
			releases = [cached.release];
		} else {
			try {
				({ group, releases } = await musicBrainz.getReleaseGroupWithReleases(mbid));
			} catch {
				throw error(404, 'Album not found on MusicBrainz');
			}
			// Kept for next time without holding this page for it.
			void cacheAlbum(mbid, group.artist.mbid).catch(() => {});
		}

		const deezerAlbum = await withEnrichmentTimeout(
			fetchDeezerAlbumMatch(group.artist.name, group.title, group.primaryType),
			null
		);

		const primary = pickPrimaryRelease(releases);

		let release: MusicAlbumPageData['release'] = null;
		let featured: string[] = [];
		let featuredRoles: Record<string, string> = {};
		let fans: number | null = null;
		let artworkUrl: string | null = null;
		let similarArtists: MusicSimilarArtist[] = [];

		if (deezerAlbum) {
			// A match exists: build the release from Deezer's tracks, fan count
			// and true contributor roles - all from one ungated request - instead
			// of paying for a second MusicBrainz round trip through the same rate
			// gate the first request just cleared. Country/status have no Deezer
			// equivalent, so those two still come from the edition list the first
			// request already returned, at no extra cost.
			const tracks = deezerTracks(deezerAlbum);
			({ featured, featuredRoles } = deezerContributors(deezerAlbum, group.artist.name));
			fans = deezerAlbum.fans ?? null;
			artworkUrl = pickImage(deezerAlbum.cover_big, deezerAlbum.cover_xl, deezerAlbum.cover_medium);
			release = {
				labelName: deezerAlbum.label || null,
				catalogNumber: null,
				barcode: deezerAlbum.upc || null,
				country: primary?.country ?? null,
				status: primary?.status ?? null,
				year: yearOf(deezerAlbum.release_date) ?? primary?.year ?? null,
				mediaCount: 1,
				trackCount: deezerAlbum.nb_tracks ?? tracks.length,
				duration:
					deezerAlbum.duration ?? tracks.reduce((sum, track) => sum + (track.duration ?? 0), 0),
				tracks
			};
			similarArtists = deezerAlbum.artist?.id
				? (await withEnrichmentTimeout(deezer.artistRelated(deezerAlbum.artist.id, 5), [])).map(
						(rel) => ({
							deezerId: rel.id,
							name: rel.name,
							imageUrl: pickImage(rel.picture_big, rel.picture_xl, rel.picture_medium)
						})
					)
				: [];
		} else if (primary) {
			// No Deezer match: fall back to MusicBrainz's own tracklist, the one
			// request this page cannot avoid paying the rate gate for.
			let mbRelease: MusicRelease;
			try {
				mbRelease = cached?.release ?? (await musicBrainz.getRelease(primary.mbid));
			} catch {
				throw error(404, 'Album not found on MusicBrainz');
			}
			release = {
				labelName: mbRelease.labelName ?? null,
				catalogNumber: mbRelease.catalogNumber ?? null,
				barcode: mbRelease.barcode ?? null,
				country: mbRelease.country ?? null,
				status: mbRelease.status ?? null,
				year: mbRelease.year ?? null,
				mediaCount: mbRelease.mediaCount,
				trackCount: mbRelease.trackCount,
				duration: mbRelease.duration,
				tracks: mbRelease.tracks.map((track) => ({
					title: track.title,
					artistCredit: track.artistCredit ?? null,
					discNumber: track.discNumber,
					trackNumber: track.trackNumber,
					duration: track.duration ?? null,
					// MusicBrainz has no preview clip or explicit-lyrics flag.
					previewUrl: null,
					explicit: null
				}))
			};
			featured = deriveFeaturedArtists(
				mbRelease.tracks.map((track) => track.artistCredit ?? null),
				group.artist.name
			);
		}

		return {
			provider: 'musicbrainz',
			group: {
				mbid: group.mbid,
				deezerId: deezerAlbum?.id ?? null,
				title: group.title,
				primaryType: group.primaryType ?? null,
				secondaryTypes: group.secondaryTypes ?? [],
				firstReleaseDate: group.firstReleaseDate ?? null,
				year: group.year ?? null,
				artist: {
					mbid: group.artist.mbid,
					deezerId: deezerAlbum?.artist?.id ?? null,
					name: group.artist.name
				},
				genres: group.genres ?? []
			},
			release,
			libraryAlbumId: null,
			libraryAlbumHasFile: null,
			featured,
			featuredRoles,
			fans,
			artworkUrl,
			similarArtists
		} satisfies MusicAlbumPageData;
	});
}

/** `/discover/music/<id>`: an MBID, or `deezer-album-<id>` from a browse row. */
export async function loadAlbumPage(
	id: string,
	hidden?: HiddenLibraries
): Promise<MusicAlbumPageData> {
	return withLibraryState(await loadCatalogAlbumPage(id), hidden);
}

/** Applied after the page cache, so an add or a finished download shows on the next load. */
function withLibraryState(page: MusicAlbumPageData, hidden?: HiddenLibraries): MusicAlbumPageData {
	const { group, release, provider } = page;
	// A MusicBrainz page borrows Deezer's barcode, possibly from another edition.
	const fromDeezer = provider === 'deezer';
	const stored = matchStoredAlbum(storedAlbums(hidden), {
		mbid: group.mbid,
		deezerId: fromDeezer ? group.deezerId : null,
		barcode: fromDeezer ? release?.barcode : null,
		title: group.title,
		artist: group.artist.name,
		primaryType: group.primaryType
	});
	if (!stored) return page;
	if (!release) {
		return { ...page, libraryAlbumId: stored.id, libraryAlbumHasFile: stored.hasFile };
	}
	const matched = matchPlayableTracks(stored.id, release.tracks);
	return {
		...page,
		libraryAlbumId: stored.id,
		libraryAlbumHasFile: matched.some(Boolean),
		release: {
			...release,
			tracks: release.tracks.map((track, index) => ({
				...track,
				libraryTrackId: matched[index]
			}))
		}
	};
}

async function loadCatalogAlbumPage(id: string): Promise<MusicAlbumPageData> {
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
		// page, so this rarely costs a real request.
		const [albums, related, genreList] = await Promise.all([
			deezer.artistAlbums(id, 500),
			deezer.artistRelated(id, 20),
			deezer.genres()
		]);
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
				barcode: album.upc ?? null,
				inLibrary: false
			})),
			artworkUrl: pickImage(artist.picture_big, artist.picture_xl, artist.picture_medium),
			similarArtists: related.map((rel) => ({
				deezerId: rel.id,
				name: rel.name,
				imageUrl: pickImage(rel.picture_big, rel.picture_xl, rel.picture_medium)
			})),
			fans: artist.nb_fan ?? null,
			libraryArtistId: null
		} satisfies MusicArtistPageData;
	});
}

async function loadArtistFromMusicBrainz(mbid: string): Promise<MusicArtistPageData> {
	return cachedByKey(`artist:${mbid}`, async () => {
		// Library artists have a local copy, which skips the rate gate entirely.
		const cached = readArtist(mbid);
		let artist;
		try {
			artist = cached?.artist ?? (await musicBrainz.getArtist(mbid));
		} catch {
			throw error(404, 'Artist not found on MusicBrainz');
		}

		// The release-group browse (gated) and the Deezer side-lookup (not
		// gated) run together - fans/similar artists/cover art MusicBrainz has
		// no equivalent for, filled in from a provider that costs nothing extra
		// to ask since it was never waiting on the gate in the first place. Both
		// sides of that side-lookup are capped (see withEnrichmentTimeout) so a
		// slow or unresponsive Deezer degrades this page gracefully instead of
		// adding its own several-second wait on top of MusicBrainz's.
		const [releaseGroups, supplement] = await Promise.all([
			cached?.releaseGroups ??
				allReleaseGroups({ mbid, name: artist.name }).then((found) => {
					if (found.complete) writeArtist(mbid, { artist, releaseGroups: found.releaseGroups });
					return found.releaseGroups;
				}),
			withEnrichmentTimeout(fetchDeezerArtistSupplement(artist.name), {
				deezerId: null,
				fans: null,
				imageUrl: null,
				similarArtists: []
			})
		]);

		// A title match against the artist's own Deezer discography, so the grid
		// paints with real covers instead of waiting on a Cover Art Archive
		// lookup per tile - the matching is local (no extra Deezer call per
		// release group), so a mismatch only risks a wrong cover, not a wrong
		// click: every tile still links by its own MusicBrainz id.
		const deezerAlbums = supplement.deezerId
			? await withEnrichmentTimeout(deezer.artistAlbums(supplement.deezerId, 500), [])
			: [];
		// The same edition first, then any edition of the work, of the same kind.
		const deezerAlbumFor = (title: string, primaryType?: string | null) => {
			const sameKind = deezerAlbums.filter((album) =>
				sameReleaseKind(primaryType, deezerPrimaryType(album))
			);
			return (
				sameKind.find((album) => identityKey(album.title ?? '') === identityKey(title)) ??
				sameKind.find((album) => coreTitle(album.title ?? '') === coreTitle(title))
			);
		};

		return {
			provider: 'musicbrainz',
			artist: {
				mbid,
				deezerId: supplement.deezerId,
				name: artist.name,
				disambiguation: artist.disambiguation ?? null,
				type: artist.type ?? null,
				country: artist.country ?? null,
				genres: artist.genres ?? []
			},
			releaseGroups: releaseGroups.map((group) => {
				const deezerMatch = deezerAlbumFor(group.title, group.primaryType);
				return {
					mbid: group.mbid,
					deezerId: deezerMatch?.id ?? null,
					title: group.title,
					primaryType: group.primaryType ?? null,
					secondaryTypes: group.secondaryTypes ?? [],
					year: group.year ?? null,
					artworkUrl: deezerMatch
						? pickImage(deezerMatch.cover_big, deezerMatch.cover_xl, deezerMatch.cover_medium)
						: null,
					inLibrary: false
				};
			}),
			artworkUrl: supplement.imageUrl,
			similarArtists: supplement.similarArtists,
			fans: supplement.fans,
			libraryArtistId: null
		} satisfies MusicArtistPageData;
	});
}

/** `/discover/music/artist/<id>`: an MBID, or `deezer-artist-<id>`. */
export async function loadArtistPage(
	id: string,
	hidden?: HiddenLibraries
): Promise<MusicArtistPageData> {
	return withArtistLibraryState(await loadCatalogArtistPage(id), hidden);
}

/** Outside the page cache, for the same reason as the album page's. */
function withArtistLibraryState(
	page: MusicArtistPageData,
	hidden?: HiddenLibraries
): MusicArtistPageData {
	const stored = storedAlbums(hidden);
	const requested = requestedAlbums();
	const { mbid, name } = page.artist;
	return {
		...page,
		libraryArtistId: findStoredArtist(name, mbid, hidden)?.id ?? null,
		releaseGroups: page.releaseGroups.map((group) => ({
			...group,
			requested:
				matchStoredAlbum(requested, {
					mbid: group.mbid,
					title: group.title,
					artist: name,
					primaryType: group.primaryType
				}) !== null,
			inLibrary:
				matchStoredAlbum(stored, {
					mbid: group.mbid,
					// A MusicBrainz row's Deezer id is a title guess, for artwork.
					deezerId: page.provider === 'deezer' ? group.deezerId : null,
					barcode: group.barcode,
					title: group.title,
					artist: name,
					primaryType: group.primaryType
				}) !== null
		}))
	};
}

async function loadCatalogArtistPage(id: string): Promise<MusicArtistPageData> {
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
