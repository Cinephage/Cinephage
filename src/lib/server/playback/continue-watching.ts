/**
 * Cross-device Continue Watching: the user's unfinished playback rows enriched
 * with the library metadata the player needs to draw resume cards (artwork,
 * series/episode labels) without having watched on this device first.
 */

import { and, desc, eq, inArray, gt } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import {
	episodeFiles,
	episodes,
	movieFiles,
	movies,
	playbackProgress,
	series
} from '#lib/server/db/schema.js';
import {
	NOTHING_HIDDEN,
	visibleMovie,
	visibleSeries,
	type HiddenLibraries
} from '#lib/server/library/visibility.js';

export interface ContinueWatchingItem {
	kind: 'movie' | 'episode';
	fileId: string;
	/** Movie title, or series title for an episode. */
	title: string;
	seriesId: string | null;
	seasonNumber: number | null;
	episodeNumber: number | null;
	episodeTitle: string | null;
	posterPath: string | null;
	backdropPath: string | null;
	positionSec: number;
	durationSec: number;
	updatedAt: string;
}

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;

interface MovieMeta {
	title: string;
	posterPath: string | null;
	backdropPath: string | null;
}

interface EpisodeMeta {
	seriesId: string;
	seriesTitle: string;
	seasonNumber: number;
	episodeNumber: number;
	episodeTitle: string | null;
	posterPath: string | null;
	backdropPath: string | null;
}

export async function listContinueWatching(
	userId: string,
	limit = DEFAULT_LIMIT,
	hidden: HiddenLibraries = NOTHING_HIDDEN
): Promise<ContinueWatchingItem[]> {
	const take = Math.min(MAX_LIMIT, Math.max(1, Math.trunc(limit) || DEFAULT_LIMIT));
	const rows = await db
		.select()
		.from(playbackProgress)
		.where(
			and(
				eq(playbackProgress.userId, userId),
				eq(playbackProgress.completed, false),
				gt(playbackProgress.positionMs, 0)
			)
		)
		.orderBy(desc(playbackProgress.updatedAt))
		.all();
	if (rows.length === 0) return [];

	const movieIds = rows.filter((row) => row.kind === 'movie').map((row) => row.fileId);
	const episodeFileIds = rows.filter((row) => row.kind === 'episode').map((row) => row.fileId);

	const movieMeta = new Map<string, MovieMeta>();
	if (movieIds.length > 0) {
		const found = await db
			.select({
				fileId: movieFiles.id,
				title: movies.title,
				posterPath: movies.posterPath,
				backdropPath: movies.backdropPath
			})
			.from(movieFiles)
			.innerJoin(movies, eq(movieFiles.movieId, movies.id))
			.where(and(inArray(movieFiles.id, movieIds), visibleMovie(hidden)))
			.all();
		for (const row of found) {
			movieMeta.set(row.fileId, {
				title: row.title,
				posterPath: row.posterPath ?? null,
				backdropPath: row.backdropPath ?? null
			});
		}
	}

	const episodeMeta = new Map<string, EpisodeMeta>();
	if (episodeFileIds.length > 0) {
		const files = await db
			.select({
				id: episodeFiles.id,
				seriesId: episodeFiles.seriesId,
				episodeIds: episodeFiles.episodeIds
			})
			.from(episodeFiles)
			.where(inArray(episodeFiles.id, episodeFileIds))
			.all();
		const episodeIds = [
			...new Set(files.flatMap((file) => (Array.isArray(file.episodeIds) ? file.episodeIds : [])))
		];
		const episodeRows = new Map<
			string,
			{
				seriesId: string;
				seriesTitle: string;
				seasonNumber: number;
				episodeNumber: number;
				title: string | null;
				posterPath: string | null;
				backdropPath: string | null;
			}
		>();
		if (episodeIds.length > 0) {
			const found = await db
				.select({
					id: episodes.id,
					seriesId: episodes.seriesId,
					seriesTitle: series.title,
					seasonNumber: episodes.seasonNumber,
					episodeNumber: episodes.episodeNumber,
					title: episodes.title,
					posterPath: series.posterPath,
					backdropPath: series.backdropPath
				})
				.from(episodes)
				.innerJoin(series, eq(episodes.seriesId, series.id))
				.where(and(inArray(episodes.id, episodeIds), visibleSeries(hidden)))
				.all();
			for (const row of found) episodeRows.set(row.id, row);
		}
		for (const file of files) {
			const ids = Array.isArray(file.episodeIds) ? file.episodeIds : [];
			const match = ids.map((id) => episodeRows.get(id)).find((entry) => entry !== undefined);
			if (!match) continue;
			episodeMeta.set(file.id, {
				seriesId: match.seriesId,
				seriesTitle: match.seriesTitle,
				seasonNumber: match.seasonNumber,
				episodeNumber: match.episodeNumber,
				episodeTitle: match.title ?? null,
				posterPath: match.posterPath ?? null,
				backdropPath: match.backdropPath ?? null
			});
		}
	}

	const items: ContinueWatchingItem[] = [];
	for (const row of rows) {
		const positionSec = Math.round(row.positionMs) / 1000;
		const durationSec = Math.round(row.durationMs) / 1000;
		if (row.kind === 'movie') {
			const meta = movieMeta.get(row.fileId);
			if (!meta) continue;
			items.push({
				kind: 'movie',
				fileId: row.fileId,
				title: meta.title,
				seriesId: null,
				seasonNumber: null,
				episodeNumber: null,
				episodeTitle: null,
				posterPath: meta.posterPath,
				backdropPath: meta.backdropPath,
				positionSec,
				durationSec,
				updatedAt: row.updatedAt
			});
		} else {
			const meta = episodeMeta.get(row.fileId);
			if (!meta) continue;
			items.push({
				kind: 'episode',
				fileId: row.fileId,
				title: meta.seriesTitle,
				seriesId: meta.seriesId,
				seasonNumber: meta.seasonNumber,
				episodeNumber: meta.episodeNumber,
				episodeTitle: meta.episodeTitle,
				posterPath: meta.posterPath,
				backdropPath: meta.backdropPath,
				positionSec,
				durationSec,
				updatedAt: row.updatedAt
			});
		}
	}
	return items.slice(0, take);
}
