/**
 * A user's music listening profile, built from `music_play_state`.
 *
 * One row per (user, track) is the only personal music signal Cinephage
 * stores: how many sessions started, how far the latest one reached, and when.
 * This module is the one definition of what those numbers mean:
 *
 * - `play_count` counts playback sessions started, not finished listens.
 * - `completed` proves only the latest session; a later partial clears it.
 * - `credited_sessions` drops the latest session when the visible position is
 *   below the "half the track or four minutes, whichever is shorter" bar;
 *   earlier sessions stay credited because they cannot be re-checked.
 *
 * A mix, a stats strip and a personal list all read their numbers from here,
 * so "how much did they play this" has a single answer.
 */
import { eq } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { albums, artists, musicPlayState, tracks } from '#lib/server/db/schema.js';
import { likedMediaIds } from '#lib/server/likes.js';

/** A track counts as finished at 95 percent of its duration. */
export const MUSIC_CREDITED_RATIO = 0.95;
/** The credit bar is half the track, capped at four minutes. */
const CREDIT_BAR_MS = 240_000;
const MAX_ARTISTS = 100;
const MAX_TRACKS = 100;
const MAX_GENRES = 12;

/** A like doubles that track's weight in a smart list's seed ranking. */
export const LIKED_WEIGHT_BOOST = 2;

export type PlayConfidence = 'high' | 'medium' | 'low';

export interface PlayCredit {
	/** Position over duration; 0 when the duration is unknown. */
	ratio: number;
	/** The latest session reached 95 percent or was explicitly completed. */
	full: boolean;
	/** The latest session passed the credit bar. */
	latestCredit: boolean;
	/** Session starts, minus the latest when it did not pass the bar. */
	creditedSessions: number;
	confidence: PlayConfidence;
}

export interface PlayCreditInput {
	playCount: number;
	positionMs: number;
	durationMs: number;
	completed: boolean;
}

export function creditPlay(row: PlayCreditInput): PlayCredit {
	const ratio = row.durationMs > 0 ? row.positionMs / row.durationMs : 0;
	const full = row.completed || ratio >= MUSIC_CREDITED_RATIO;
	const barMs = Math.min(0.5 * row.durationMs, CREDIT_BAR_MS);
	const latestCredit = full || (row.durationMs > 0 && row.positionMs >= barMs);
	const creditedSessions = latestCredit
		? Math.max(row.playCount, 0)
		: Math.max(row.playCount - 1, 0);
	return {
		ratio,
		full,
		latestCredit,
		creditedSessions,
		confidence: full ? 'high' : latestCredit ? 'medium' : 'low'
	};
}

/** ln(1 + credited) over ln(1 + the top artist's credited); 0 when nothing is credited. */
export function affinityOf(creditedSessions: number, topCreditedSessions: number): number {
	if (creditedSessions <= 0 || topCreditedSessions <= 0) return 0;
	return Math.log1p(creditedSessions) / Math.log1p(topCreditedSessions);
}

export interface ListeningArtist {
	artistId: string;
	name: string;
	mbid: string | null;
	genres: string[];
	creditedSessions: number;
	completedTracks: number;
	lastPlayedAt: string | null;
	affinity: number;
	/** Credited sessions on this artist's tracks the account liked; lifts its weight. */
	likedSessions?: number;
	/** Set by a recency-tuned profile; scoring reads this instead of creditedSessions. */
	weight?: number;
}

export interface ListeningTrack {
	trackId: string;
	title: string;
	artistId: string;
	artistName: string;
	artistMbid: string | null;
	albumId: string;
	albumTitle: string;
	recordingMbid: string | null;
	durationSec: number | null;
	creditedSessions: number;
	playCount: number;
	completed: boolean;
	confidence: PlayConfidence;
	lastPlayedAt: string;
	/** Set when the account liked this track; doubles its smart-list weight. */
	liked?: boolean;
	/** Set by a recency-tuned profile; scoring reads this instead of creditedSessions. */
	weight?: number;
}

export interface ListeningGenre {
	name: string;
	weight: number;
	share: number;
}

export interface ListeningProfile {
	userId: string;
	generatedAt: string;
	/** Every `music_play_state` row for the user. */
	totalRows: number;
	/** Rows with at least one credited session. */
	creditedRows: number;
	/** Rows that contributed nothing (latest below the bar, no earlier play). */
	ignoredRows: number;
	creditedSessions: number;
	artists: ListeningArtist[];
	tracks: ListeningTrack[];
	genres: ListeningGenre[];
	/** Share of credited sessions whose artist or album carries a genre. */
	genreCoverage: number;
	/** True when no credited artist can seed anything (no MBID or no credit). */
	coldStart: boolean;
}

function round3(value: number): number {
	return Math.round(value * 1000) / 1000;
}

function genreList(value: string[] | null | undefined): string[] {
	if (!Array.isArray(value)) return [];
	return value
		.filter((entry): entry is string => typeof entry === 'string')
		.map((entry) => entry.trim().toLowerCase())
		.filter((entry) => entry.length > 0);
}

export function buildListeningProfile(userId: string): ListeningProfile {
	const rows = db
		.select({
			playCount: musicPlayState.playCount,
			positionMs: musicPlayState.positionMs,
			durationMs: musicPlayState.durationMs,
			completed: musicPlayState.completed,
			lastPlayedAt: musicPlayState.lastPlayedAt,
			trackId: tracks.id,
			trackTitle: tracks.title,
			recordingMbid: tracks.recordingMbid,
			trackDuration: tracks.duration,
			albumId: albums.id,
			albumTitle: albums.title,
			albumGenres: albums.genres,
			artistId: artists.id,
			artistName: artists.name,
			artistMbid: artists.mbid,
			artistGenres: artists.genres
		})
		.from(musicPlayState)
		.innerJoin(tracks, eq(musicPlayState.trackId, tracks.id))
		.innerJoin(albums, eq(tracks.albumId, albums.id))
		.innerJoin(artists, eq(albums.artistId, artists.id))
		.where(eq(musicPlayState.userId, userId))
		.all();

	const likedTrackIds = likedMediaIds(userId, 'music-track');
	const trackRows: ListeningTrack[] = [];
	const artistMap = new Map<
		string,
		{
			artistId: string;
			name: string;
			mbid: string | null;
			genres: string[];
			creditedSessions: number;
			completedTracks: number;
			lastPlayedAt: string | null;
			likedSessions: number;
		}
	>();

	const genreWeights = new Map<string, number>();
	let creditedRows = 0;
	let creditedSessions = 0;
	let coveredSessions = 0;

	for (const row of rows) {
		const durationMs =
			row.durationMs > 0 ? row.durationMs : Math.max(0, row.trackDuration ?? 0) * 1000;
		const credit = creditPlay({
			playCount: row.playCount,
			positionMs: row.positionMs,
			durationMs,
			completed: row.completed
		});
		if (credit.creditedSessions <= 0) continue;

		creditedRows += 1;
		creditedSessions += credit.creditedSessions;

		const liked = likedTrackIds.has(row.trackId);
		trackRows.push({
			trackId: row.trackId,
			title: row.trackTitle,
			artistId: row.artistId,
			artistName: row.artistName,
			artistMbid: row.artistMbid,
			albumId: row.albumId,
			albumTitle: row.albumTitle,
			recordingMbid: row.recordingMbid ?? null,
			durationSec: row.trackDuration ?? null,
			creditedSessions: credit.creditedSessions,
			playCount: row.playCount,
			completed: credit.full,
			confidence: credit.confidence,
			lastPlayedAt: row.lastPlayedAt,
			...(liked ? { liked: true } : {})
		});

		const artistGenres = genreList(row.artistGenres);
		const artist = artistMap.get(row.artistId) ?? {
			artistId: row.artistId,
			name: row.artistName,
			mbid: row.artistMbid ?? null,
			genres: artistGenres,
			creditedSessions: 0,
			completedTracks: 0,
			lastPlayedAt: null,
			likedSessions: 0
		};
		artist.creditedSessions += credit.creditedSessions;
		if (liked) artist.likedSessions += credit.creditedSessions;
		if (credit.full) artist.completedTracks += 1;
		if (credit.latestCredit && (!artist.lastPlayedAt || row.lastPlayedAt > artist.lastPlayedAt)) {
			artist.lastPlayedAt = row.lastPlayedAt;
		}
		artistMap.set(row.artistId, artist);

		const rowGenres = artistGenres.length > 0 ? artistGenres : genreList(row.albumGenres);
		if (rowGenres.length > 0) {
			coveredSessions += credit.creditedSessions;
			for (const genre of new Set(rowGenres)) {
				genreWeights.set(genre, (genreWeights.get(genre) ?? 0) + credit.creditedSessions);
			}
		}
	}

	const artistsSorted = [...artistMap.values()].sort(
		(a, b) =>
			b.creditedSessions - a.creditedSessions ||
			b.completedTracks - a.completedTracks ||
			a.name.localeCompare(b.name) ||
			a.artistId.localeCompare(b.artistId)
	);
	const topArtistCredited = artistsSorted[0]?.creditedSessions ?? 0;
	const topArtists: ListeningArtist[] = artistsSorted.slice(0, MAX_ARTISTS).map((artist) => ({
		...artist,
		affinity: round3(affinityOf(artist.creditedSessions, topArtistCredited))
	}));

	const topTracks = trackRows
		.sort(
			(a, b) =>
				b.creditedSessions - a.creditedSessions ||
				Number(b.completed) - Number(a.completed) ||
				b.lastPlayedAt.localeCompare(a.lastPlayedAt) ||
				a.title.localeCompare(b.title) ||
				a.trackId.localeCompare(b.trackId)
		)
		.slice(0, MAX_TRACKS);

	const topGenres: ListeningGenre[] = [...genreWeights.entries()]
		.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
		.slice(0, MAX_GENRES)
		.map(([name, weight]) => ({
			name,
			weight,
			share: creditedSessions > 0 ? round3(weight / creditedSessions) : 0
		}));

	return {
		userId,
		generatedAt: new Date().toISOString(),
		totalRows: rows.length,
		creditedRows,
		ignoredRows: rows.length - creditedRows,
		creditedSessions,
		artists: topArtists,
		tracks: topTracks,
		genres: topGenres,
		genreCoverage: creditedSessions > 0 ? round3(coveredSessions / creditedSessions) : 0,
		coldStart: !topArtists.some((artist) => artist.mbid && artist.creditedSessions >= 1)
	};
}

/** Days after which a recent play's contribution halves in a tuned profile. */
export const RECENT_HALF_LIFE_DAYS = 30;

function recencyFactor(lastPlayedAt: string | null | undefined, nowMs: number): number {
	if (!lastPlayedAt) return 0;
	const at = new Date(lastPlayedAt).getTime();
	if (!Number.isFinite(at)) return 0;
	const days = Math.max(0, (nowMs - at) / 86_400_000);
	return Math.pow(0.5, days / RECENT_HALF_LIFE_DAYS);
}

/**
 * Re-rank a profile by a recency weight.
 *
 * `recentShare` 0 means all-time plays count exactly as in `buildListeningProfile`
 * (the profile is returned untouched); 100 scales each credited session by how
 * recently the track/artist was last played (30-day half-life). The raw
 * `creditedSessions` stay on every entry for display and reasons; scoring in
 * the personal list reads `weight`.
 */
export function tuneProfileRecency(
	profile: ListeningProfile,
	recentShare: number,
	now: Date | string = new Date()
): ListeningProfile {
	const share = Math.min(100, Math.max(0, Number.isFinite(recentShare) ? recentShare : 0)) / 100;
	const hasLikeSignals =
		profile.tracks.some((track) => track.liked) ||
		profile.artists.some((artist) => (artist.likedSessions ?? 0) > 0);
	if (share === 0 && !hasLikeSignals) return profile;
	const nowMs = now instanceof Date ? now.getTime() : new Date(now).getTime();
	const keep = 1 - share;
	const tune = (entry: {
		creditedSessions: number;
		lastPlayedAt: string | null;
		liked?: boolean;
		likedSessions?: number;
	}): number => {
		// A like is an explicit signal on top of the play counts: the track's own
		// weight doubles, and an artist gets the same extra credit for its liked tracks.
		const credits = entry.liked
			? entry.creditedSessions * LIKED_WEIGHT_BOOST
			: entry.creditedSessions + (entry.likedSessions ?? 0) * (LIKED_WEIGHT_BOOST - 1);
		return round3(credits * (keep + share * recencyFactor(entry.lastPlayedAt, nowMs)));
	};

	const artists = profile.artists
		.map((artist) => ({ ...artist, weight: tune(artist) }))
		.sort(
			(a, b) =>
				(b.weight ?? 0) - (a.weight ?? 0) ||
				b.creditedSessions - a.creditedSessions ||
				b.completedTracks - a.completedTracks ||
				a.name.localeCompare(b.name) ||
				a.artistId.localeCompare(b.artistId)
		);
	const topWeight = artists[0]?.weight ?? 0;
	const tunedArtists = artists.map((artist) => ({
		...artist,
		affinity: round3(affinityOf(artist.weight ?? 0, topWeight))
	}));

	const tracks = profile.tracks
		.map((track) => ({ ...track, weight: tune(track) }))
		.sort(
			(a, b) =>
				(b.weight ?? 0) - (a.weight ?? 0) ||
				b.creditedSessions - a.creditedSessions ||
				Number(b.completed) - Number(a.completed) ||
				b.lastPlayedAt.localeCompare(a.lastPlayedAt) ||
				a.title.localeCompare(b.title) ||
				a.trackId.localeCompare(b.trackId)
		);

	return { ...profile, artists: tunedArtists, tracks };
}
