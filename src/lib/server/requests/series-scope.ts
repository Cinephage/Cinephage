/**
 * Maps what a request names to the episodes of a series in the library, and
 * monitors exactly those.
 *
 * Requests number seasons and episodes in TMDB's default order. A series
 * stored under another ordering numbers them differently, so its episodes are
 * matched by their TMDB episode id, never by number.
 */

import { eq, inArray } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { episodes, seasons, series } from '#lib/server/db/schema.js';
import { tmdb } from '#lib/server/tmdb.js';
import { orderingFromColumns } from '#lib/server/metadata/ordering/types.js';
import { createChildLogger } from '#lib/logging/index.js';
import { REQUEST_REFUSALS } from '#lib/shared/request-refusals.js';
import {
	isSeriesRefreshing,
	startRefresh,
	stopRefresh
} from '#lib/server/library/ActiveSearchTracker.js';
import { refreshSeries } from '#lib/server/library/series-refresh.js';
import { RequestError, type RequestEpisodeEntry, type RequestScope } from './types.js';

const logger = createChildLogger({ module: 'RequestSeriesScope', logDomain: 'system' });

export type LibrarySeries = Pick<
	typeof series.$inferSelect,
	'id' | 'tmdbId' | 'title' | 'monitored' | 'episodeOrdering' | 'episodeGroupId'
>;

export interface LibraryEpisode {
	id: string;
	seasonId: string | null;
	storedSeason: number;
	storedEpisode: number;
	/** Numbering requests use; null when the episode cannot be matched to it. */
	seasonNumber: number | null;
	episodeNumber: number | null;
	hasFile: boolean | null;
	monitored: boolean | null;
}

export async function findLibrarySeries(
	where: { tmdbId: number } | { id: string }
): Promise<LibrarySeries | null> {
	const [show] = await db
		.select({
			id: series.id,
			tmdbId: series.tmdbId,
			title: series.title,
			monitored: series.monitored,
			episodeOrdering: series.episodeOrdering,
			episodeGroupId: series.episodeGroupId
		})
		.from(series)
		.where('id' in where ? eq(series.id, where.id) : eq(series.tmdbId, where.tmdbId))
		.limit(1);
	return show ?? null;
}

export function usesDefaultOrdering(show: LibrarySeries): boolean {
	return orderingFromColumns(show.episodeOrdering, show.episodeGroupId).source === 'tmdb';
}

/** Every season number a scope touches. */
export function scopeSeasonNumbers(scope: RequestScope): number[] {
	return [...new Set([...scope.seasons, ...scope.episodes.map((e) => e.seasonNumber)])];
}

/**
 * The series' episodes, numbered the way requests number them. For another
 * ordering this reads one TMDB season per entry of `seasonNumbers` (all of
 * TMDB's seasons without it); the default ordering needs no request. Seasons
 * that could not be read are added to `unreadSeasons`.
 */
export async function loadLibraryEpisodes(
	show: LibrarySeries,
	seasonNumbers?: number[],
	unreadSeasons?: Set<number>
): Promise<LibraryEpisode[]> {
	const rows = await db
		.select({
			id: episodes.id,
			seasonId: episodes.seasonId,
			tmdbId: episodes.tmdbId,
			storedSeason: episodes.seasonNumber,
			storedEpisode: episodes.episodeNumber,
			hasFile: episodes.hasFile,
			monitored: episodes.monitored
		})
		.from(episodes)
		.where(eq(episodes.seriesId, show.id));

	if (usesDefaultOrdering(show)) {
		return rows.map(({ tmdbId: _tmdbId, ...row }) => ({
			...row,
			seasonNumber: row.storedSeason,
			episodeNumber: row.storedEpisode
		}));
	}

	const numbering = await defaultNumbering(show.tmdbId, seasonNumbers, unreadSeasons);
	return rows.map(({ tmdbId, ...row }) => {
		const match = tmdbId === null ? undefined : numbering.get(tmdbId);
		return {
			...row,
			seasonNumber: match?.seasonNumber ?? null,
			episodeNumber: match?.episodeNumber ?? null
		};
	});
}

/** TMDB episode id -> number in TMDB's default order. */
async function defaultNumbering(
	tmdbId: number,
	seasonNumbers?: number[],
	unreadSeasons?: Set<number>
): Promise<Map<number, RequestEpisodeEntry>> {
	const numbering = new Map<number, RequestEpisodeEntry>();
	const wanted =
		seasonNumbers ??
		((await tmdb.getTVShow(tmdbId)).seasons ?? []).map((season) => season.season_number);
	for (const seasonNumber of wanted) {
		try {
			const season = await tmdb.getSeason(tmdbId, seasonNumber);
			for (const episode of season.episodes ?? []) {
				numbering.set(episode.id, { seasonNumber, episodeNumber: episode.episode_number });
			}
		} catch (error) {
			// Its episodes stay unmatched, which callers treat as not in the library.
			unreadSeasons?.add(seasonNumber);
			logger.warn(
				{ tmdbId, seasonNumber, error: error instanceof Error ? error.message : String(error) },
				'[Requests] Season could not be read from TMDB'
			);
		}
	}
	return numbering;
}

/** The episodes a request scope names. */
export function episodesInScope(rows: LibraryEpisode[], scope: RequestScope): LibraryEpisode[] {
	const wholeSeasons = new Set(scope.seasons);
	const picked = new Set(scope.episodes.map((e) => `${e.seasonNumber}x${e.episodeNumber}`));
	return rows.filter(
		(row) =>
			row.seasonNumber !== null &&
			(wholeSeasons.has(row.seasonNumber) || picked.has(`${row.seasonNumber}x${row.episodeNumber}`))
	);
}

/** Whether the library has something for every season and episode named. */
function listsScope(rows: LibraryEpisode[], scope: RequestScope): boolean {
	return (
		scope.seasons.every((season) => rows.some((row) => row.seasonNumber === season)) &&
		scope.episodes.every((e) =>
			rows.some(
				(row) => row.seasonNumber === e.seasonNumber && row.episodeNumber === e.episodeNumber
			)
		)
	);
}

/** A series a request refreshed this recently is not refreshed again. */
export const REQUEST_REFRESH_COOLDOWN_MS = 10 * 60 * 1000;

/** Series id -> when a request last refreshed it. */
const refreshedByRequest = new Map<string, number>();

export function forgetRequestRefreshes(): void {
	refreshedByRequest.clear();
}

/**
 * The library's episodes for a request. A season or episode without rows gets
 * the series' seasons and episodes refreshed first, as the Refresh action
 * does; if it is still missing the request is refused, since nothing could
 * ever happen with it.
 */
export async function requireListedEpisodes(
	show: LibrarySeries,
	scope: RequestScope
): Promise<LibraryEpisode[]> {
	const seasonNumbers = scopeSeasonNumbers(scope);
	const rows = await loadLibraryEpisodes(show, seasonNumbers);
	if (listsScope(rows, scope)) return rows;

	await refreshForRequest(show.id);
	const refreshed = await findLibrarySeries({ id: show.id });
	if (!refreshed)
		throw new RequestError('not_found', 'The series is no longer in the library', 404);
	const after = await loadLibraryEpisodes(refreshed, seasonNumbers);
	if (listsScope(after, scope)) return after;

	const code = usesDefaultOrdering(refreshed) ? 'not_listed' : 'ordering_unresolved';
	throw new RequestError(code, REQUEST_REFUSALS[code], 409);
}

async function refreshForRequest(seriesId: string): Promise<void> {
	const [seriesData] = await db.select().from(series).where(eq(series.id, seriesId));
	if (!seriesData) return;

	// No await between the checks and startRefresh: two requests at the same
	// moment must not both refresh.
	if (isSeriesRefreshing(seriesId)) {
		throw new RequestError('refresh_running', REQUEST_REFUSALS.refresh_running, 409);
	}
	const last = refreshedByRequest.get(seriesId);
	if (last !== undefined && Date.now() - last < REQUEST_REFRESH_COOLDOWN_MS) return;
	const refreshId = `request-${seriesId}`;
	startRefresh(refreshId, { seriesId });
	try {
		await refreshSeries(seriesData, { newRowsFollowChoices: true });
		refreshedByRequest.set(seriesId, Date.now());
	} finally {
		stopRefresh(refreshId);
	}
}

/**
 * Monitor the given episodes so that the scheduled searches want them, and
 * nothing that they did not want before. Where a series or season flag has to
 * be switched on, everything below it that is not in `episodeIds` is switched
 * off in the same transaction: it was not effectively monitored until now.
 *
 * `fresh` is for a series the request has just added, where nothing was wanted
 * before. `seasonNumbers` (stored numbering) are switched on even without an
 * episode, so episodes listed later are picked up.
 *
 * The specials' episode flags are never switched off; when the series gets
 * switched on only the specials season is, which keeps them unwanted.
 */
export function monitorExactly(
	show: LibrarySeries,
	episodeIds: ReadonlySet<string>,
	options: { fresh?: boolean; seasonNumbers?: number[] } = {}
): void {
	const seriesSwitchedOn = options.fresh === true || !show.monitored;
	db.transaction((tx) => {
		if (!show.monitored) {
			tx.update(series).set({ monitored: true }).where(eq(series.id, show.id)).run();
		}
		const rows = tx
			.select({ id: episodes.id, seasonId: episodes.seasonId })
			.from(episodes)
			.where(eq(episodes.seriesId, show.id))
			.all();
		const seasonRows = tx
			.select({
				id: seasons.id,
				seasonNumber: seasons.seasonNumber,
				monitored: seasons.monitored
			})
			.from(seasons)
			.where(eq(seasons.seriesId, show.id))
			.all();
		const wantedSeasonIds = new Set(
			rows.filter((row) => episodeIds.has(row.id)).map((row) => row.seasonId)
		);

		const off: string[] = [];
		for (const season of seasonRows) {
			const wanted =
				wantedSeasonIds.has(season.id) ||
				(options.seasonNumbers?.includes(season.seasonNumber) ?? false);
			const below = rows.filter((row) => row.seasonId === season.id && !episodeIds.has(row.id));
			if (wanted) {
				if (seriesSwitchedOn || !season.monitored) {
					tx.update(seasons).set({ monitored: true }).where(eq(seasons.id, season.id)).run();
					off.push(...below.map((row) => row.id));
				}
			} else if (seriesSwitchedOn) {
				tx.update(seasons).set({ monitored: false }).where(eq(seasons.id, season.id)).run();
				if (season.seasonNumber !== 0) off.push(...below.map((row) => row.id));
			}
		}

		setEpisodeFlags(tx, off, false);
		setEpisodeFlags(tx, [...episodeIds], true);
	});
}

function setEpisodeFlags(
	tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
	ids: string[],
	monitored: boolean
): void {
	// Batched: long-running daily shows exceed SQLite's bound-variable limit.
	for (let i = 0; i < ids.length; i += 500) {
		tx.update(episodes)
			.set({ monitored })
			.where(inArray(episodes.id, ids.slice(i, i + 500)))
			.run();
	}
}
