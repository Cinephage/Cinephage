/**
 * What is happening to an approved request right now, derived from the
 * download queue and the library files at read time. Nothing here is stored:
 * the request status, the availability projector and notifications do not
 * know about these states.
 */

import { and, eq, inArray, or } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import {
	albums,
	downloadQueue,
	episodes,
	series,
	type RequestRecord
} from '#lib/server/db/schema.js';
import type { QueueStatus } from '#lib/types/queue.js';
import {
	loadLibraryEpisodes,
	scopeSeasonNumbers,
	usesDefaultOrdering,
	type LibrarySeries
} from './series-scope.js';
import type { RequestDerivedStatus } from './types.js';

export interface RequestProgress {
	derivedStatus: RequestDerivedStatus;
	/** Percent in steps of 10 while downloading, otherwise null. */
	downloadProgress: number | null;
}

/** Downloaded and waiting for, or in, import. */
const DOWNLOADED_STATUSES: readonly string[] = [
	'completed',
	'postprocessing',
	'importing',
	'seeding'
] satisfies QueueStatus[];

/**
 * Queue rows that still have something to deliver. Imported rows (also the
 * ones still seeding), failed and removed rows do not.
 */
const IN_FLIGHT_STATUSES: readonly string[] = [
	'queued',
	'downloading',
	'stalled',
	'awaiting',
	'paused',
	...DOWNLOADED_STATUSES
];

type QueueRow = {
	movieId: string | null;
	seriesId: string | null;
	mediaItemId: string | null;
	episodeIds: string[] | null;
	seasonNumber: number | null;
	status: string;
	progress: string | null;
};

/** An episode numbered as requests number it, with its number in the library. */
type EpisodeRow = {
	id: string;
	storedSeason: number;
	seasonNumber: number | null;
	episodeNumber: number | null;
	hasFile: boolean | null;
};

/**
 * Progress for the approved requests among `rows`, keyed by request id.
 * Requests with nothing to show have no entry. Runs at most three queries,
 * however many rows are passed, plus one per series stored in another episode
 * order than TMDB's, which is also matched through TMDB (cached).
 */
export async function loadRequestProgress(
	rows: RequestRecord[]
): Promise<Map<string, RequestProgress>> {
	const result = new Map<string, RequestProgress>();
	const approved = rows.filter((r) => r.status === 'approved');

	const movieIds = unique(approved.map((r) => (r.mediaType === 'movie' ? r.movieId : null)));
	const seriesIds = unique(approved.map((r) => (r.mediaType === 'series' ? r.seriesId : null)));
	const albumIds = unique(approved.map((r) => (r.mediaType === 'music' ? r.albumId : null)));
	if (movieIds.length + seriesIds.length + albumIds.length === 0) return result;

	// The queue knows albums by their media item, not by the album id.
	const albumRows =
		albumIds.length > 0
			? await db
					.select({ id: albums.id, mediaItemId: albums.mediaItemId })
					.from(albums)
					.where(inArray(albums.id, albumIds))
			: [];
	const mediaItemByAlbum = new Map(albumRows.map((a) => [a.id, a.mediaItemId]));
	const mediaItemIds = unique(albumRows.map((a) => a.mediaItemId));

	const queue: QueueRow[] = await db
		.select({
			movieId: downloadQueue.movieId,
			seriesId: downloadQueue.seriesId,
			mediaItemId: downloadQueue.mediaItemId,
			episodeIds: downloadQueue.episodeIds,
			seasonNumber: downloadQueue.seasonNumber,
			status: downloadQueue.status,
			progress: downloadQueue.progress
		})
		.from(downloadQueue)
		.where(
			and(
				inArray(downloadQueue.status, [...IN_FLIGHT_STATUSES]),
				or(
					inArray(downloadQueue.movieId, movieIds),
					inArray(downloadQueue.seriesId, seriesIds),
					inArray(downloadQueue.mediaItemId, mediaItemIds)
				)
			)
		);

	// Each row brings its series' episode order, which decides how it is numbered.
	const episodeRows =
		seriesIds.length > 0
			? await db
					.select({
						id: episodes.id,
						seriesId: episodes.seriesId,
						seasonNumber: episodes.seasonNumber,
						episodeNumber: episodes.episodeNumber,
						hasFile: episodes.hasFile,
						show: {
							id: series.id,
							tmdbId: series.tmdbId,
							title: series.title,
							monitored: series.monitored,
							episodeOrdering: series.episodeOrdering,
							episodeGroupId: series.episodeGroupId
						}
					})
					.from(episodes)
					.innerJoin(series, eq(series.id, episodes.seriesId))
					.where(inArray(episodes.seriesId, seriesIds))
			: [];
	const otherOrder = new Map<string, LibrarySeries>(
		episodeRows.filter((e) => !usesDefaultOrdering(e.show)).map((e) => [e.seriesId, e.show])
	);

	const queueByMovie = groupBy(queue, (q) => q.movieId);
	const queueBySeries = groupBy(queue, (q) => q.seriesId);
	const queueByMediaItem = groupBy(queue, (q) => q.mediaItemId);
	const episodesBySeries = groupBy(episodeRows, (e) => e.seriesId);

	for (const request of approved) {
		let downloads: QueueRow[] = [];
		let partial = false;

		if (request.mediaType === 'movie' && request.movieId) {
			downloads = queueByMovie.get(request.movieId) ?? [];
		} else if (request.mediaType === 'music' && request.albumId) {
			const mediaItemId = mediaItemByAlbum.get(request.albumId);
			downloads = (mediaItemId && queueByMediaItem.get(mediaItemId)) || [];
		} else if (request.mediaType === 'series' && request.seriesId) {
			// Requests use TMDB's numbering: another order is matched as approval does.
			const show = otherOrder.get(request.seriesId);
			const rows: EpisodeRow[] = show
				? await loadLibraryEpisodes(
						show,
						scopeSeasonNumbers({
							seasons: request.seasons ?? [],
							episodes: request.episodes ?? []
						})
					)
				: (episodesBySeries.get(request.seriesId) ?? []).map((e) => ({
						...e,
						storedSeason: e.seasonNumber
					}));
			const scope = readSeriesScope(request, rows, !show);
			partial = scope.hasSome && scope.isMissingSome;
			downloads = (queueBySeries.get(request.seriesId) ?? []).filter(scope.wants);
		}

		if (downloads.length > 0) {
			result.set(request.id, {
				derivedStatus: 'downloading',
				downloadProgress: coarseProgress(downloads)
			});
		} else if (partial) {
			result.set(request.id, {
				derivedStatus: 'partially_available',
				downloadProgress: null
			});
		}
	}

	return result;
}

/**
 * The requested part of a series: what of it is on disk, and whether a queue
 * row brings something that is still missing. A requested season or episode
 * without a library row counts as missing, as in the fulfilment check.
 */
function readSeriesScope(request: RequestRecord, rows: EpisodeRow[], sameNumbering: boolean) {
	const seasons = new Set(request.seasons ?? []);
	const picks = new Set(
		(request.episodes ?? []).map((e) => `${e.seasonNumber}x${e.episodeNumber}`)
	);
	const requested = rows.filter(
		(e) =>
			e.seasonNumber !== null &&
			(seasons.has(e.seasonNumber) || picks.has(`${e.seasonNumber}x${e.episodeNumber}`))
	);
	const knownSeasons = new Set(rows.map((e) => e.seasonNumber));
	const knownKeys = new Set(rows.map((e) => `${e.seasonNumber}x${e.episodeNumber}`));

	const missing = requested.filter((e) => !e.hasFile);
	const missingIds = new Set(missing.map((e) => e.id));
	// Season numbers a season pack could still deliver something for.
	const missingSeasons = new Set(missing.map((e) => e.seasonNumber as number));
	for (const season of seasons) {
		if (!knownSeasons.has(season)) missingSeasons.add(season);
	}
	for (const e of request.episodes ?? []) {
		if (!knownKeys.has(`${e.seasonNumber}x${e.episodeNumber}`)) {
			missingSeasons.add(e.seasonNumber);
		}
	}

	// Queue rows carry the library's numbers. A season without rows has none yet.
	const queueSeasons = sameNumbering ? missingSeasons : new Set(missing.map((e) => e.storedSeason));

	return {
		hasSome: requested.some((e) => e.hasFile),
		isMissingSome: missingSeasons.size > 0,
		wants: (q: QueueRow): boolean => {
			// The episode list is the precise one: multi-season packs carry the
			// first season only in seasonNumber.
			if (q.episodeIds?.length) return q.episodeIds.some((id) => missingIds.has(id));
			if (q.seasonNumber !== null) return queueSeasons.has(q.seasonNumber);
			return missingSeasons.size > 0;
		}
	};
}

/** Mean over the matching downloads, rounded down to 10 percent. */
function coarseProgress(downloads: QueueRow[]): number {
	const total = downloads.reduce((sum, q) => {
		if (DOWNLOADED_STATUSES.includes(q.status)) return sum + 1;
		const value = Number(q.progress);
		return sum + (Number.isFinite(value) ? Math.min(Math.max(value, 0), 1) : 0);
	}, 0);
	// Floating point puts the mean of three times 0.7 just under 0.7; without
	// the tolerance that would show one step low.
	return Math.floor((total / downloads.length) * 10 + 1e-9) * 10;
}

function unique(values: (string | null)[]): string[] {
	return [...new Set(values.filter((v): v is string => !!v))];
}

function groupBy<T>(items: T[], key: (item: T) => string | null): Map<string, T[]> {
	const groups = new Map<string, T[]>();
	for (const item of items) {
		const k = key(item);
		if (!k) continue;
		const group = groups.get(k);
		if (group) group.push(item);
		else groups.set(k, [item]);
	}
	return groups;
}
