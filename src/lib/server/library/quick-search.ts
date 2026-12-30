/**
 * Title lookup over the local library, for the global search palette.
 *
 * Matches the stored title and original title (SQLite LIKE, so ASCII is
 * case-insensitive) and ranks exact matches, then prefix matches, then the
 * rest. It reads only the movies and series tables: no TMDB round trip, so it
 * answers as the person types and works without a TMDB key.
 */

import { and, asc, or, sql, type SQL, type AnyColumn } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { movies, series } from '#lib/server/db/schema.js';
import { NOTHING_HIDDEN, visibleMovie, visibleSeries, type HiddenLibraries } from './visibility.js';

export interface QuickSearchItem {
	id: string;
	tmdbId: number;
	title: string;
	year: number | null;
	posterPath: string | null;
	hasFile: boolean;
}

export interface QuickSearchResult {
	movies: QuickSearchItem[];
	series: QuickSearchItem[];
}

export const QUICK_SEARCH_DEFAULT_LIMIT = 8;
export const QUICK_SEARCH_MAX_LIMIT = 20;

/** Escapes LIKE wildcards so a typed `%` or `_` matches itself. */
export function escapeLikePattern(value: string): string {
	return value.replace(/[\\%_]/g, (char) => `\\${char}`);
}

function likeEscaped(column: AnyColumn, pattern: string): SQL {
	return sql`${column} LIKE ${pattern} ESCAPE '\\'`;
}

/** 0 = exact title, 1 = title starts with the query, 2 = anything else. */
function relevance(title: AnyColumn, query: string, prefix: string): SQL {
	return sql`CASE WHEN lower(${title}) = lower(${query}) THEN 0 WHEN ${likeEscaped(title, prefix)} THEN 1 ELSE 2 END`;
}

export async function searchLibraryTitles(
	rawQuery: string,
	limit = QUICK_SEARCH_DEFAULT_LIMIT,
	hidden: HiddenLibraries = NOTHING_HIDDEN
): Promise<QuickSearchResult> {
	const query = rawQuery.trim();
	if (!query) return { movies: [], series: [] };

	const take = Math.min(Math.max(1, Math.floor(limit)), QUICK_SEARCH_MAX_LIMIT);
	const escaped = escapeLikePattern(query);
	const contains = `%${escaped}%`;
	const prefix = `${escaped}%`;

	const [movieRows, seriesRows] = await Promise.all([
		db
			.select({
				id: movies.id,
				tmdbId: movies.tmdbId,
				title: movies.title,
				year: movies.year,
				posterPath: movies.posterPath,
				hasFile: movies.hasFile
			})
			.from(movies)
			.where(
				and(
					or(likeEscaped(movies.title, contains), likeEscaped(movies.originalTitle, contains)),
					visibleMovie(hidden)
				)
			)
			.orderBy(relevance(movies.title, query, prefix), asc(movies.title))
			.limit(take),
		db
			.select({
				id: series.id,
				tmdbId: series.tmdbId,
				title: series.title,
				year: series.year,
				posterPath: series.posterPath,
				episodeFileCount: series.episodeFileCount
			})
			.from(series)
			.where(
				and(
					or(likeEscaped(series.title, contains), likeEscaped(series.originalTitle, contains)),
					visibleSeries(hidden)
				)
			)
			.orderBy(relevance(series.title, query, prefix), asc(series.title))
			.limit(take)
	]);

	return {
		movies: movieRows.map((row) => ({ ...row, hasFile: row.hasFile ?? false })),
		series: seriesRows.map(({ episodeFileCount, ...row }) => ({
			...row,
			hasFile: (episodeFileCount ?? 0) > 0
		}))
	};
}
