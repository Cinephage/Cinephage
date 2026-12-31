/**
 * A personal music list preview: unknown songs, artists and albums for one
 * user, computed from what they played, with no row written and nothing added.
 *
 * Sources (all keyless):
 * - seeds: the user's credited plays (`listening-profile.ts`);
 * - similar songs: ListenBrainz Labs similar-recordings seeded by the user's
 *   played recordings (session co-listening, so it reaches unknown artists);
 * - similar artists: ListenBrainz Labs similar-artists seeded by the user's
 *   top artists;
 * - unknown albums: the unowned studio releases of the seed artists (from the
 *   local MusicBrainz catalogue cache) ranked by ListenBrainz play counts, plus
 *   the release behind a candidate song.
 *
 * This module is read-only; the smart-list refresh in
 * `smartlists/music/refresh.ts` turns its sections into list items.
 */
import { eq } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { albums, artists, tracks } from '#lib/server/db/schema.js';
import { releaseGroupCoverUrl } from '#lib/music/cover-art.js';
import { foldedTitleWords } from '#lib/utils/title-words.js';
import {
	affinityOf,
	buildListeningProfile,
	tuneProfileRecency,
	type ListeningArtist,
	type ListeningProfile,
	type ListeningTrack,
	type PlayConfidence
} from './listening-profile.js';
import { similarArtists, type SimilarArtist } from './similar-artists.js';
import { similarRecordings, type SimilarRecording } from './similar-recordings.js';
import {
	listenBrainz,
	type RecordingRelease,
	type ReleaseGroupPopularity
} from './listenbrainz.js';
import { readArtist } from './catalog-cache.js';
import { musicBrainz } from './musicbrainz.js';
import type { MusicReleaseGroup } from './types.js';

/** Secondary types that are not studio releases for this purpose. */
const EXCLUDED_SECONDARY_TYPES = new Set([
	'Compilation',
	'Live',
	'Remix',
	'Demo',
	'Interview',
	'Soundtrack'
]);

export interface PersonalLimits {
	seedArtists: number;
	seedTracks: number;
	songs: number;
	artists: number;
	albums: number;
	albumsPerSeed: number;
	songAlbums: number;
	/** Similar recordings per seed considered for metadata lookup. */
	metadataPerSeed: number;
}

export const DEFAULT_PERSONAL_LIMITS: PersonalLimits = {
	seedArtists: 3,
	seedTracks: 3,
	songs: 12,
	artists: 8,
	albums: 8,
	albumsPerSeed: 2,
	songAlbums: 4,
	metadataPerSeed: 12
};

export interface OwnedCatalog {
	artistMbids: Set<string>;
	artistNames: Set<string>;
	albumMbids: Set<string>;
	recordingMbids: Set<string>;
	/** `folded title|folded artist` for every owned track. */
	trackKeys: Set<string>;
}

export interface PersonalListSources {
	owned: OwnedCatalog;
	/** Keyed by seed artist MBID. null = the Labs service failed. */
	similarArtists: Map<string, SimilarArtist[] | null>;
	/** Keyed by seed recording MBID. null = the Labs service failed. */
	similarRecordings: Map<string, SimilarRecording[] | null>;
	recordingReleases: Map<string, RecordingRelease>;
	releaseGroupPopularity: Map<string, ReleaseGroupPopularity>;
	/** Keyed by seed artist MBID: their release groups from the catalogue cache. */
	artistCatalogs: Map<string, MusicReleaseGroup[]>;
	/**
	 * Recordings by similar artists, used only when no similar-recording
	 * candidate survived (Labs returns an empty list for some seeds).
	 */
	fallbackSongs: FallbackArtistSongs[];
	/**
	 * Unowned albums by the closest similar artists, fetched only when the
	 * seed artists have fewer unowned studio albums than the album limit asks
	 * for. Ranked below a seed artist's own albums, like the neighbour songs.
	 */
	similarArtistCatalogs?: SimilarArtistCatalog[];
}

export interface SimilarArtistCatalog {
	artistMbid: string;
	artistName: string;
	/** The seed artist whose Labs similar-artists list attached them. */
	seedArtistName: string;
	/** 1-based rank in that seed's list. */
	rank: number;
	/** Seed affinity * similarity * rank decay * 0.85, 0..1. */
	affinity: number;
	groups: MusicReleaseGroup[];
}

export interface FallbackArtistSongs {
	artistMbid: string;
	artistName: string;
	seedArtistName: string;
	/** Similar-artist affinity, 0..1. */
	affinity: number;
	/** 1-based rank of the artist in that seed's Labs list. */
	rank: number;
	recordings: Array<{
		recordingMbid: string;
		title: string;
		releaseGroupMbid: string;
		releaseName: string | null;
		year: number | null;
	}>;
}

export interface PersonalSeedArtist {
	artistId: string;
	name: string;
	mbid: string;
	creditedSessions: number;
	completedTracks: number;
	affinity: number;
}

export interface PersonalSongCandidate {
	recordingMbid: string;
	title: string;
	artistName: string;
	releaseGroupMbid: string;
	releaseName: string | null;
	year: number | null;
	/** 0..1; see the formula in `selectSongs`. */
	score: number;
	reason: string;
}

export interface PersonalArtistCandidate {
	mbid: string;
	name: string;
	score: number;
	reason: string;
}

export interface PersonalAlbumCandidate {
	releaseGroupMbid: string;
	title: string;
	artistName: string;
	year: number | null;
	primaryType: string | null;
	score: number;
	reason: string;
	coverUrl: string;
}

export interface PersonalListSections {
	seedArtists: PersonalSeedArtist[];
	songs: PersonalSongCandidate[];
	artists: PersonalArtistCandidate[];
	albums: PersonalAlbumCandidate[];
}

export interface PersonalListStats {
	totalRows: number;
	creditedRows: number;
	ignoredRows: number;
	creditedSessions: number;
	topArtists: Array<{
		name: string;
		mbid: string | null;
		creditedSessions: number;
		completedTracks: number;
	}>;
	topTracks: Array<{
		title: string;
		artistName: string;
		creditedSessions: number;
		playCount: number;
		confidence: PlayConfidence;
	}>;
	genres: Array<{ name: string; share: number }>;
	genreCoverage: number;
}

export interface PersonalListPreview extends PersonalListSections {
	generatedAt: string;
	coldStart: boolean;
	stats: PersonalListStats;
	/** What could not be reached or answered during the build. */
	notes: string[];
}

function fold(text: string): string {
	return foldedTitleWords(text).join(' ');
}

export function trackKey(title: string, artistName: string): string {
	return `${fold(title)}|${fold(artistName)}`;
}

function round3(value: number): number {
	return Math.round(value * 1000) / 1000;
}

function clamp01(value: number): number {
	if (!Number.isFinite(value)) return 0;
	return Math.min(1, Math.max(0, value));
}

function isStudioRelease(group: MusicReleaseGroup): boolean {
	const type = group.primaryType ?? 'Album';
	if (type !== 'Album' && type !== 'EP') return false;
	return !(group.secondaryTypes ?? []).some((entry) => EXCLUDED_SECONDARY_TYPES.has(entry));
}

export interface PersonalListOptions {
	/** 0 = all-time plays, 100 = recent plays only (30-day half-life). Default 50. */
	recentShare?: number;
	/** Max songs offered by a refresh; 0 turns songs off. Default 12. */
	songLimit?: number;
	/** Max albums offered by a refresh; 0 turns albums off. Default 8. */
	albumLimit?: number;
}

function clampIntOption(value: unknown, min: number, max: number, fallback: number): number {
	const parsed = typeof value === 'number' ? value : Number(value);
	if (!Number.isFinite(parsed)) return fallback;
	return Math.min(Math.max(Math.round(parsed), min), max);
}

/** Sizing that follows the per-list song/album caps so the pool can fill them. */
export function personalLimitsFor(options: PersonalListOptions = {}): PersonalLimits {
	const songs = clampIntOption(options.songLimit, 0, 200, DEFAULT_PERSONAL_LIMITS.songs);
	const albums = clampIntOption(options.albumLimit, 0, 200, DEFAULT_PERSONAL_LIMITS.albums);
	// Bigger sections need more seeds to fill from: a handful of seed tracks or
	// seed artists can only ever surface a handful of songs and albums, however
	// high the per-refresh limits are set. Both stay capped so a request cannot
	// snowball into dozens of MusicBrainz lookups.
	const seedTracks = Math.min(
		12,
		Math.max(DEFAULT_PERSONAL_LIMITS.seedTracks, Math.ceil(songs / 10))
	);
	const seedArtists = Math.min(
		12,
		Math.max(DEFAULT_PERSONAL_LIMITS.seedArtists, Math.ceil(albums / 4))
	);
	return {
		...DEFAULT_PERSONAL_LIMITS,
		songs,
		albums,
		seedTracks,
		seedArtists,
		metadataPerSeed: Math.max(
			DEFAULT_PERSONAL_LIMITS.metadataPerSeed,
			Math.ceil((songs * 1.4) / seedTracks) + 2
		),
		albumsPerSeed: Math.max(DEFAULT_PERSONAL_LIMITS.albumsPerSeed, Math.ceil(albums / seedArtists)),
		songAlbums: Math.max(DEFAULT_PERSONAL_LIMITS.songAlbums, Math.min(songs, 24))
	};
}

/** Scoring credit: recency-tuned weight when present, otherwise the raw credit. */
function weightOf(entry: { creditedSessions: number; weight?: number }): number {
	return entry.weight ?? entry.creditedSessions;
}

function seedArtistsOf(profile: ListeningProfile, limit: number): PersonalSeedArtist[] {
	const topWeight = weightOf(profile.artists[0] ?? { creditedSessions: 0 });
	return profile.artists
		.filter((artist): artist is ListeningArtist & { mbid: string } => Boolean(artist.mbid))
		.filter((artist) => weightOf(artist) > 0)
		.slice(0, limit)
		.map((artist) => ({
			artistId: artist.artistId,
			name: artist.name,
			mbid: artist.mbid,
			creditedSessions: artist.creditedSessions,
			completedTracks: artist.completedTracks,
			affinity: round3(affinityOf(weightOf(artist), topWeight))
		}));
}

function seedTracksOf(
	profile: ListeningProfile,
	limit: number
): Array<ListeningTrack & { recordingMbid: string }> {
	return profile.tracks
		.filter((track): track is ListeningTrack & { recordingMbid: string } =>
			Boolean(track.recordingMbid)
		)
		.filter((track) => weightOf(track) > 0)
		.slice(0, limit);
}

/**
 * Songs similar to the user's most credited tracks.
 *
 * score = 0.55 * how much they played the seed track
 *       + 0.45 * how close the neighbour is (score / the list's top score)
 *               * rank decay (1 / sqrt(position + 1))
 */
export function selectSongs(
	profile: ListeningProfile,
	sources: PersonalListSources,
	limits: PersonalLimits
): PersonalSongCandidate[] {
	const seeds = seedTracksOf(profile, limits.seedTracks);
	const topCredited = seeds[0] ? weightOf(seeds[0]) : 0;
	const pool = new Map<string, PersonalSongCandidate>();

	for (const seed of seeds) {
		const list = sources.similarRecordings.get(seed.recordingMbid) ?? null;
		if (!list || list.length === 0) continue;
		const maxScore = Math.max(...list.map((row) => row.score), 0) || 1;
		const seedAffinity = affinityOf(weightOf(seed), topCredited);
		list.forEach((neighbour, index) => {
			if (sources.owned.recordingMbids.has(neighbour.recordingMbid)) return;
			if (sources.owned.trackKeys.has(trackKey(neighbour.title, neighbour.artistName))) return;
			const release = sources.recordingReleases.get(neighbour.recordingMbid);
			if (!release) return;
			if (sources.owned.albumMbids.has(release.releaseGroupMbid)) return;

			const similarity = clamp01(neighbour.score / maxScore);
			const rankWeight = 1 / Math.sqrt(index + 1);
			const score = round3(0.55 * seedAffinity + 0.45 * similarity * rankWeight);
			const candidate: PersonalSongCandidate = {
				recordingMbid: neighbour.recordingMbid,
				title: neighbour.title,
				artistName: neighbour.artistName,
				releaseGroupMbid: release.releaseGroupMbid,
				releaseName: release.releaseName ?? neighbour.releaseName,
				year: release.year,
				score,
				reason: `Because you played "${seed.title}" by ${seed.artistName} (${seed.creditedSessions}x); listeners who play it also play this`
			};
			const existing = pool.get(neighbour.recordingMbid);
			if (!existing || candidate.score > existing.score)
				pool.set(neighbour.recordingMbid, candidate);
		});
	}

	return [...pool.values()]
		.sort(
			(a, b) =>
				b.score - a.score ||
				a.title.localeCompare(b.title) ||
				a.recordingMbid.localeCompare(b.recordingMbid)
		)
		.slice(0, limits.songs);
}

interface RankedSimilarArtist {
	mbid: string;
	name: string;
	seedName: string;
	rank: number;
	affinity: number;
}

/**
 * The user's closest similar artists, deduped across seeds and minus what they
 * already own. affinity = seed affinity * similarity * rank decay * 0.85, so a
 * neighbour never outranks the artist the user actually plays.
 */
function rankedSimilarArtists(
	seeds: PersonalSeedArtist[],
	sources: PersonalListSources
): RankedSimilarArtist[] {
	const seedMbids = new Set(seeds.map((seed) => seed.mbid));
	const pool = new Map<string, RankedSimilarArtist>();
	for (const seed of seeds) {
		const list = sources.similarArtists.get(seed.mbid) ?? [];
		if (list.length === 0) continue;
		const maxScore = Math.max(...list.map((entry) => entry.score), 0) || 1;
		list.forEach((entry, index) => {
			if (seedMbids.has(entry.mbid)) return;
			if (sources.owned.artistMbids.has(entry.mbid)) return;
			if (sources.owned.artistNames.has(fold(entry.name))) return;
			const affinity = round3(
				seed.affinity * clamp01(entry.score / maxScore) * (1 / Math.sqrt(index + 1)) * 0.85
			);
			const existing = pool.get(entry.mbid);
			if (!existing || affinity > existing.affinity) {
				pool.set(entry.mbid, {
					mbid: entry.mbid,
					name: entry.name,
					seedName: seed.name,
					rank: index + 1,
					affinity
				});
			}
		});
	}
	return [...pool.values()].sort(
		(a, b) => b.affinity - a.affinity || a.name.localeCompare(b.name) || a.mbid.localeCompare(b.mbid)
	);
}

/**
 * Songs by similar artists, for seeds where Labs similar-recordings answers
 * with an empty list. score = 0.70 * similar-artist affinity + 0.30 * the
 * recording's position in the artist's MusicBrainz results.
 */
function fallbackArtistSongs(
	sources: PersonalListSources,
	limits: PersonalLimits
): PersonalSongCandidate[] {
	const pool = new Map<string, PersonalSongCandidate>();
	for (const fallback of sources.fallbackSongs ?? []) {
		fallback.recordings.forEach((recording, index) => {
			if (sources.owned.recordingMbids.has(recording.recordingMbid)) return;
			if (sources.owned.trackKeys.has(trackKey(recording.title, fallback.artistName))) return;
			if (sources.owned.albumMbids.has(recording.releaseGroupMbid)) return;
			const score = round3(0.7 * fallback.affinity + 0.3 * (1 / Math.sqrt(index + 1)));
			const candidate: PersonalSongCandidate = {
				recordingMbid: recording.recordingMbid,
				title: recording.title,
				artistName: fallback.artistName,
				releaseGroupMbid: recording.releaseGroupMbid,
				releaseName: recording.releaseName,
				year: recording.year,
				score,
				reason: `By ${fallback.artistName}, similar to ${fallback.seedArtistName} (#${fallback.rank} on ListenBrainz)`
			};
			const existing = pool.get(recording.recordingMbid);
			if (!existing || candidate.score > existing.score) {
				pool.set(recording.recordingMbid, candidate);
			}
		});
	}
	return [...pool.values()]
		.sort(
			(a, b) =>
				b.score - a.score ||
				a.title.localeCompare(b.title) ||
				a.recordingMbid.localeCompare(b.recordingMbid)
		)
		.slice(0, limits.songs);
}

/**
 * Artists similar to the user's seed artists, minus anyone already in the
 * library. score = seed affinity * similarity * rank decay * 0.85, so a
 * neighbour never outranks the artist the user actually plays.
 */
export function selectArtists(
	profile: ListeningProfile,
	sources: PersonalListSources,
	limits: PersonalLimits
): PersonalArtistCandidate[] {
	const seeds = seedArtistsOf(profile, limits.seedArtists);
	const seedMbids = new Set(seeds.map((seed) => seed.mbid));
	const pool = new Map<string, PersonalArtistCandidate>();

	for (const seed of seeds) {
		const list = sources.similarArtists.get(seed.mbid) ?? null;
		if (!list || list.length === 0) continue;
		const maxScore = Math.max(...list.map((row) => row.score), 0) || 1;
		list.forEach((neighbour, index) => {
			if (seedMbids.has(neighbour.mbid)) return;
			if (sources.owned.artistMbids.has(neighbour.mbid)) return;
			if (sources.owned.artistNames.has(fold(neighbour.name))) return;
			const similarity = clamp01(neighbour.score / maxScore);
			const rankWeight = 1 / Math.sqrt(index + 1);
			const score = round3(seed.affinity * similarity * rankWeight * 0.85);
			const candidate: PersonalArtistCandidate = {
				mbid: neighbour.mbid,
				name: neighbour.name,
				score,
				reason: `Similar to ${seed.name} (#${index + 1} on ListenBrainz)`
			};
			const existing = pool.get(neighbour.mbid);
			if (!existing || candidate.score > existing.score) pool.set(neighbour.mbid, candidate);
		});
	}

	return [...pool.values()]
		.sort(
			(a, b) => b.score - a.score || a.name.localeCompare(b.name) || a.mbid.localeCompare(b.mbid)
		)
		.slice(0, limits.artists);
}

/**
 * Albums the user does not own: the seed artists' unowned studio releases
 * (ranked by ListenBrainz listens) plus the release behind a candidate song.
 * score = 0.55 * seed affinity + 0.45 * popularity (log-normalised); a
 * song-derived album keeps the song's score.
 */
export function selectAlbums(
	profile: ListeningProfile,
	sources: PersonalListSources,
	songs: PersonalSongCandidate[],
	limits: PersonalLimits
): PersonalAlbumCandidate[] {
	const seeds = seedArtistsOf(profile, limits.seedArtists);
	const pool = new Map<string, PersonalAlbumCandidate>();

	const popularityOf = (mbid: string): number =>
		sources.releaseGroupPopularity.get(mbid)?.listenCount ?? 0;

	const seedCatalogs = seeds.map((seed) => ({
		seed,
		groups: (sources.artistCatalogs.get(seed.mbid) ?? [])
			.filter((group) => Boolean(group.mbid) && isStudioRelease(group))
			.filter((group) => !sources.owned.albumMbids.has(group.mbid))
	}));
	const similarCatalogs = (sources.similarArtistCatalogs ?? []).map((similar) => ({
		similar,
		groups: similar.groups
			.filter((group) => Boolean(group.mbid) && isStudioRelease(group))
			.filter((group) => !sources.owned.albumMbids.has(group.mbid))
	}));
	const maxPopularity = Math.max(
		0,
		...seedCatalogs.flatMap(({ groups }) => groups.map((group) => popularityOf(group.mbid))),
		...similarCatalogs.flatMap(({ groups }) => groups.map((group) => popularityOf(group.mbid)))
	);

	for (const { seed, groups } of seedCatalogs) {
		const candidates: PersonalAlbumCandidate[] = groups.map((group) => {
			const listens = popularityOf(group.mbid);
			const popularity =
				maxPopularity > 0 && listens > 0 ? Math.log1p(listens) / Math.log1p(maxPopularity) : 0;
			const score = round3(0.55 * seed.affinity + 0.45 * popularity);
			return {
				releaseGroupMbid: group.mbid,
				title: group.title,
				artistName: group.artist?.name ?? seed.name,
				year: group.year ?? null,
				primaryType: group.primaryType ?? null,
				score,
				reason:
					listens > 0
						? `By ${seed.name}, whom you played ${seed.creditedSessions}x (${listens.toLocaleString('en-US')} listens on ListenBrainz)`
						: `By ${seed.name}, whom you played ${seed.creditedSessions}x`,
				coverUrl: releaseGroupCoverUrl(group.mbid, 250)
			};
		});
		candidates.sort(
			(a, b) => b.score - a.score || (b.year ?? 0) - (a.year ?? 0) || a.title.localeCompare(b.title)
		);
		for (const candidate of candidates.slice(0, limits.albumsPerSeed)) {
			const existing = pool.get(candidate.releaseGroupMbid);
			if (!existing || candidate.score > existing.score) {
				pool.set(candidate.releaseGroupMbid, candidate);
			}
		}
	}

	for (const { similar, groups } of similarCatalogs) {
		const candidates: PersonalAlbumCandidate[] = groups.map((group) => {
			const listens = popularityOf(group.mbid);
			const popularity =
				maxPopularity > 0 && listens > 0 ? Math.log1p(listens) / Math.log1p(maxPopularity) : 0;
			const score = round3(0.85 * (0.55 * similar.affinity + 0.45 * popularity));
			return {
				releaseGroupMbid: group.mbid,
				title: group.title,
				artistName: group.artist?.name ?? similar.artistName,
				year: group.year ?? null,
				primaryType: group.primaryType ?? null,
				score,
				reason:
					listens > 0
						? `By ${similar.artistName}, similar to ${similar.seedArtistName} (#${similar.rank} on ListenBrainz; ${listens.toLocaleString('en-US')} listens)`
						: `By ${similar.artistName}, similar to ${similar.seedArtistName} (#${similar.rank} on ListenBrainz)`,
				coverUrl: releaseGroupCoverUrl(group.mbid, 250)
			};
		});
		candidates.sort(
			(a, b) => b.score - a.score || (b.year ?? 0) - (a.year ?? 0) || a.title.localeCompare(b.title)
		);
		for (const candidate of candidates.slice(0, limits.albumsPerSeed)) {
			const existing = pool.get(candidate.releaseGroupMbid);
			if (!existing || candidate.score > existing.score) {
				pool.set(candidate.releaseGroupMbid, candidate);
			}
		}
	}

	for (const song of songs.slice(0, limits.songAlbums)) {
		if (sources.owned.albumMbids.has(song.releaseGroupMbid)) continue;
		const existing = pool.get(song.releaseGroupMbid);
		if (existing && existing.score >= song.score) continue;
		pool.set(song.releaseGroupMbid, {
			releaseGroupMbid: song.releaseGroupMbid,
			title: song.releaseName ?? song.title,
			artistName: song.artistName,
			year: song.year,
			primaryType: null,
			score: song.score,
			reason: `The release behind "${song.title}", a song picked for you`,
			coverUrl: releaseGroupCoverUrl(song.releaseGroupMbid, 250)
		});
	}

	return [...pool.values()]
		.sort(
			(a, b) =>
				b.score - a.score ||
				a.title.localeCompare(b.title) ||
				a.releaseGroupMbid.localeCompare(b.releaseGroupMbid)
		)
		.slice(0, limits.albums);
}

/** Pure assembly: everything the fetch wrapper gathered goes in, sections come out. */
export function assemblePersonalList(
	profile: ListeningProfile,
	sources: PersonalListSources,
	limits: PersonalLimits = DEFAULT_PERSONAL_LIMITS
): PersonalListSections {
	let songs = selectSongs(profile, sources, limits);
	if (songs.length === 0 && (sources.fallbackSongs ?? []).length > 0) {
		songs = fallbackArtistSongs(sources, limits);
	}
	return {
		seedArtists: seedArtistsOf(profile, limits.seedArtists),
		songs,
		artists: selectArtists(profile, sources, limits),
		albums: selectAlbums(profile, sources, songs, limits)
	};
}

export function previewStats(profile: ListeningProfile): PersonalListStats {
	return {
		totalRows: profile.totalRows,
		creditedRows: profile.creditedRows,
		ignoredRows: profile.ignoredRows,
		creditedSessions: profile.creditedSessions,
		topArtists: profile.artists.slice(0, 8).map((artist) => ({
			name: artist.name,
			mbid: artist.mbid,
			creditedSessions: artist.creditedSessions,
			completedTracks: artist.completedTracks
		})),
		topTracks: profile.tracks.slice(0, 8).map((track) => ({
			title: track.title,
			artistName: track.artistName,
			creditedSessions: track.creditedSessions,
			playCount: track.playCount,
			confidence: track.confidence
		})),
		genres: profile.genres.slice(0, 6).map((genre) => ({
			name: genre.name,
			share: genre.share
		})),
		genreCoverage: profile.genreCoverage
	};
}

/** Everything in the library (playable or not): a candidate must not already be owned. */
export function loadOwnedCatalog(): OwnedCatalog {
	const artistRows = db.select({ mbid: artists.mbid, name: artists.name }).from(artists).all();
	const albumRows = db.select({ mbid: albums.mbid }).from(albums).all();
	const trackRows = db
		.select({
			title: tracks.title,
			recordingMbid: tracks.recordingMbid,
			artistName: artists.name
		})
		.from(tracks)
		.innerJoin(albums, eq(tracks.albumId, albums.id))
		.innerJoin(artists, eq(albums.artistId, artists.id))
		.all();

	return {
		artistMbids: new Set(artistRows.flatMap((row) => (row.mbid ? [row.mbid] : []))),
		artistNames: new Set(artistRows.map((row) => fold(row.name)).filter(Boolean)),
		albumMbids: new Set(albumRows.flatMap((row) => (row.mbid ? [row.mbid] : []))),
		recordingMbids: new Set(
			trackRows.flatMap((row) => (row.recordingMbid ? [row.recordingMbid] : []))
		),
		trackKeys: new Set(trackRows.map((row) => trackKey(row.title, row.artistName)).filter(Boolean))
	};
}

/**
 * Fetch everything the preview needs, then hand it to `assemblePersonalList`.
 * Every answer is cached in `music_lookup_cache`; a second call for the same
 * user spends no ListenBrainz requests.
 */
export async function getPersonalListPreview(
	userId: string,
	options: PersonalListOptions = {}
): Promise<PersonalListPreview> {
	const limits = personalLimitsFor(options);
	const rawProfile = buildListeningProfile(userId);
	const recentShare = clampIntOption(options.recentShare, 0, 100, 50);
	const profile = tuneProfileRecency(rawProfile, recentShare);
	const base = {
		generatedAt: new Date().toISOString(),
		stats: previewStats(rawProfile),
		notes: [] as string[]
	};
	if (rawProfile.coldStart) {
		return {
			...base,
			coldStart: true,
			seedArtists: [],
			songs: [],
			artists: [],
			albums: []
		};
	}

	const seeds = seedArtistsOf(profile, limits.seedArtists);
	const seedTracks = limits.songs > 0 ? seedTracksOf(profile, limits.seedTracks) : [];
	const owned = loadOwnedCatalog();
	const sources: PersonalListSources = {
		owned,
		similarArtists: new Map(),
		similarRecordings: new Map(),
		recordingReleases: new Map(),
		releaseGroupPopularity: new Map(),
		artistCatalogs: new Map(),
		fallbackSongs: []
	};

	for (const seed of seeds) {
		const result = await similarArtists.artistsFor(seed.mbid);
		if (result === null)
			base.notes.push(`ListenBrainz similar artists did not answer for ${seed.name}`);
		sources.similarArtists.set(seed.mbid, result);

		let groups = readArtist(seed.mbid)?.releaseGroups ?? [];
		if (groups.length === 0) {
			try {
				const page = await musicBrainz.getArtistReleaseGroups(
					seed.mbid,
					{ mbid: seed.mbid, name: seed.name },
					{ limit: 100 }
				);
				groups = page.releaseGroups;
			} catch {
				base.notes.push(`MusicBrainz catalogue did not answer for ${seed.name}`);
				groups = [];
			}
		}
		sources.artistCatalogs.set(seed.mbid, groups);
	}

	const rankedNeighbours = rankedSimilarArtists(seeds, sources);
	const unownedSeedAlbums = [...sources.artistCatalogs.values()]
		.flat()
		.filter((group) => Boolean(group.mbid) && isStudioRelease(group))
		.filter((group) => !owned.albumMbids.has(group.mbid)).length;
	if (limits.albums > 0 && unownedSeedAlbums < limits.albums) {
		const neighbourAlbumArtists = rankedNeighbours.slice(
			0,
			Math.min(8, Math.max(2, Math.ceil(limits.albums / 3)))
		);
		const similarCatalogs: SimilarArtistCatalog[] = [];
		for (const similar of neighbourAlbumArtists) {
			let groups = readArtist(similar.mbid)?.releaseGroups ?? [];
			if (groups.length === 0) {
				try {
					const page = await musicBrainz.getArtistReleaseGroups(
						similar.mbid,
						{ mbid: similar.mbid, name: similar.name },
						{ limit: 100 }
					);
					groups = page.releaseGroups;
				} catch {
					base.notes.push(`MusicBrainz catalogue did not answer for ${similar.name}`);
					groups = [];
				}
			}
			if (groups.length > 0) {
				similarCatalogs.push({
					artistMbid: similar.mbid,
					artistName: similar.name,
					seedArtistName: similar.seedName,
					rank: similar.rank,
					affinity: similar.affinity,
					groups
				});
			}
		}
		if (similarCatalogs.length > 0) sources.similarArtistCatalogs = similarCatalogs;
	}

	const recordingsToLookUp: string[] = [];
	const seenRecordings = new Set<string>();
	for (const seed of seedTracks) {
		const result = await similarRecordings.forRecording(seed.recordingMbid);
		if (result === null) {
			base.notes.push(
				`ListenBrainz similar recordings did not answer for "${seed.title}" by ${seed.artistName}`
			);
		}
		sources.similarRecordings.set(seed.recordingMbid, result);
		for (const neighbour of (result ?? []).slice(0, limits.metadataPerSeed)) {
			if (seenRecordings.has(neighbour.recordingMbid)) continue;
			if (owned.recordingMbids.has(neighbour.recordingMbid)) continue;
			if (owned.trackKeys.has(trackKey(neighbour.title, neighbour.artistName))) continue;
			seenRecordings.add(neighbour.recordingMbid);
			recordingsToLookUp.push(neighbour.recordingMbid);
		}
	}

	if (recordingsToLookUp.length > 0) {
		const releases = await listenBrainz.recordingReleases(recordingsToLookUp.slice(0, 240));
		if (releases.size === 0) {
			base.notes.push('ListenBrainz returned no releases for the candidate recordings');
		}
		sources.recordingReleases = releases;
	}

	const releaseGroupIds = [
		...new Set(
			[
				...[...sources.artistCatalogs.values()].flat(),
				...(sources.similarArtistCatalogs ?? []).flatMap((catalog) => catalog.groups)
			]
				.filter((group) => Boolean(group.mbid) && isStudioRelease(group))
				.filter((group) => !owned.albumMbids.has(group.mbid))
				.map((group) => group.mbid)
		)
	].slice(0, 300);
	if (releaseGroupIds.length > 0) {
		const popularity = await listenBrainz.releaseGroupPopularity(releaseGroupIds);
		if (popularity.size === 0) {
			base.notes.push('ListenBrainz returned no play counts for the album candidates');
		}
		sources.releaseGroupPopularity = popularity;
	}

	let sections = assemblePersonalList(profile, sources, limits);

	// Labs similar-recordings answers empty for some seeds (older or niche
	// artists). When nothing survived, fall back to recordings by the closest
	// similar artists - still songs and still seeded by what the user played.
	if (limits.songs > 0 && sections.songs.length === 0) {
		// Labs similar-recordings answers empty for some seeds (older or niche
		// artists). When nothing survived, fall back to recordings by the
		// closest similar artists - still songs and still seeded by what the
		// user played. More seeded songs earn more neighbours.
		const fallbackArtists = Math.min(8, Math.max(2, Math.ceil(limits.songs / 5)));
		const perArtist = Math.min(8, Math.max(4, Math.ceil(limits.songs / fallbackArtists)));
		const topSimilar = rankedNeighbours.slice(0, fallbackArtists);

		const fallback: FallbackArtistSongs[] = [];
		for (const similar of topSimilar) {
			try {
				const hits = await musicBrainz.searchRecordings({
					artist: similar.name,
					artistMbid: similar.mbid,
					limit: perArtist
				});
				const recordings: FallbackArtistSongs['recordings'] = [];
				for (const hit of hits) {
					if (owned.recordingMbids.has(hit.mbid)) continue;
					if (owned.trackKeys.has(trackKey(hit.title, hit.artistCredit))) continue;
					if (owned.trackKeys.has(trackKey(hit.title, similar.name))) continue;
					const groups = [...(hit.releaseGroup ? [hit.releaseGroup] : []), ...hit.releaseGroups];
					const group = groups.find(
						(entry) =>
							!owned.albumMbids.has(entry.mbid) &&
							['Album', 'EP', 'Single'].includes(entry.primaryType ?? 'Album') &&
							!(entry.secondaryTypes ?? []).some((type) => EXCLUDED_SECONDARY_TYPES.has(type))
					);
					if (!group) continue;
					recordings.push({
						recordingMbid: hit.mbid,
						title: hit.title,
						releaseGroupMbid: group.mbid,
						releaseName: group.title,
						year: group.year ?? null
					});
					if (recordings.length >= perArtist) break;
				}
				if (recordings.length > 0) {
					fallback.push({
						artistMbid: similar.mbid,
						artistName: similar.name,
						seedArtistName: similar.seedName,
						affinity: similar.affinity,
						rank: similar.rank,
						recordings
					});
				}
			} catch {
				base.notes.push(`MusicBrainz recordings did not answer for ${similar.name}`);
			}
		}

		if (fallback.length > 0) {
			sources.fallbackSongs = fallback;
			sections = assemblePersonalList(profile, sources, limits);
		} else {
			base.notes.push(
				'No songs: ListenBrainz had no similar recordings for these seeds, and their similar artists gave no MusicBrainz recordings'
			);
		}
	}

	return { ...base, coldStart: false, ...sections };
}
