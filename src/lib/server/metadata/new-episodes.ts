/**
 * Adds the seasons and episodes TMDB lists after a series was added.
 *
 * Runs as a step of the scheduled metadata refresh, which has the TMDB details
 * of every series in hand anyway. Unlike a manual refresh this never rebuilds:
 * it only inserts rows that do not exist yet. Stored rows keep their numbering,
 * monitored flag and file links, and episodes TMDB dropped or renumbered stay
 * as they are until the user refreshes the series.
 */

import { eq } from 'drizzle-orm';

import { db } from '#lib/server/db/index.js';
import { episodes, seasons, series } from '#lib/server/db/schema.js';
import { tmdb } from '#lib/server/tmdb.js';
import { isAiredEpisode } from '#lib/server/library/aired-episodes.js';
import { isSeriesRefreshing } from '#lib/server/library/ActiveSearchTracker.js';
import { refreshEpisodeCounts } from '#lib/server/library/episode-counts.js';
import { libraryMediaEvents } from '#lib/server/library/LibraryMediaEvents.js';
import {
	buildDefaultOrderingPlan,
	persistEpisodePlanIn,
	resolveEpisodeOrderingPlan,
	type SeriesEpisodePlan
} from '#lib/server/metadata/series-episode-plan.js';
import {
	describeOrdering,
	isExternalOrderingSource,
	orderingFromColumns,
	sameOrdering,
	type EpisodeOrdering
} from '#lib/server/metadata/ordering/types.js';
import type { TVShowDetails } from '#lib/types/tmdb.js';
import { toDateString } from '#lib/utils/format.js';
import { createChildLogger } from '#lib/logging/index.js';

const logger = createChildLogger({ module: 'NewEpisodes', logDomain: 'monitoring' });

type TxLike = Parameters<Parameters<typeof db.transaction>[0]>[0];
type SeriesRow = typeof series.$inferSelect;

/** Pause between season fetches, as in the manual refresh. */
const SEASON_FETCH_PACE_MS = 100;

/**
 * What was missed is added, not downloaded: an episode that aired longer ago
 * than this arrives unmonitored. In regular operation an episode is stored
 * within a day or so of being listed. Older ones turn up when this step meets a
 * series for the first time, or when TMDB fills a gap in the past; nobody waits
 * for those, and they could be many seasons at once.
 */
const CATCH_UP_AGE_DAYS = 30;

const FINISHED_STATUSES = new Set(['ended', 'canceled', 'cancelled']);

export interface NewEpisodesResult {
	seasonsAdded: number;
	episodesAdded: number;
	/** How many of these are unmonitored only because of CATCH_UP_AGE_DAYS. */
	catchUpEpisodes: number;
}

const NOTHING_ADDED: NewEpisodesResult = {
	seasonsAdded: 0,
	episodesAdded: 0,
	catchUpEpisodes: 0
};

const storedEpisodeColumns = {
	tmdbId: episodes.tmdbId,
	seasonNumber: episodes.seasonNumber,
	episodeNumber: episodes.episodeNumber,
	monitored: episodes.monitored
};
type StoredEpisode = Pick<typeof episodes.$inferSelect, keyof typeof storedEpisodeColumns>;

function isContinuing(status: string | null | undefined): boolean {
	return Boolean(status) && !FINISHED_STATUSES.has(status!.toLowerCase());
}

/**
 * Looks episodes up the way a rebuild does: TMDB's episode id is the identity,
 * the number is the fallback. An episode found either way is not new; that
 * includes one whose number is held by another episode, because making room
 * for it would mean renumbering a stored row.
 */
function indexStoredEpisodes(rows: StoredEpisode[]) {
	const tmdbIds = new Set(rows.map((row) => row.tmdbId));
	const numbers = new Set(rows.map((row) => `${row.seasonNumber}:${row.episodeNumber}`));
	return {
		has: (tmdbId: number | null | undefined, seasonNumber: number, episodeNumber: number) =>
			(tmdbId != null && tmdbIds.has(tmdbId)) || numbers.has(`${seasonNumber}:${episodeNumber}`),
		hasTmdbId: (tmdbId: number) => tmdbIds.has(tmdbId)
	};
}

/** Seasons (TMDB numbering) the details response says we do not have completely. */
function findIncompleteSeasons(
	tmdbSeries: TVShowDetails,
	storedSeasonNumbers: Set<number>,
	storedEpisodes: StoredEpisode[]
): Set<number> {
	const incomplete = new Set<number>();
	for (const summary of tmdbSeries.seasons ?? []) {
		const storedCount = storedEpisodes.filter(
			(row) => row.seasonNumber === summary.season_number
		).length;
		if (
			!storedSeasonNumbers.has(summary.season_number) ||
			(summary.episode_count ?? 0) > storedCount
		) {
			incomplete.add(summary.season_number);
		}
	}

	// A season that lost one episode on TMDB and gained another has the same
	// count as before; the last and the next episode still give it away.
	const stored = indexStoredEpisodes(storedEpisodes);
	for (const ep of [tmdbSeries.last_episode_to_air, tmdbSeries.next_episode_to_air]) {
		if (ep && !stored.has(ep.id, ep.season_number, ep.episode_number)) {
			incomplete.add(ep.season_number);
		}
	}
	return incomplete;
}

/**
 * Plan for a series in an alternate ordering, or null when there is nothing to
 * add or the ordering cannot be used. An unusable ordering never falls back to
 * TMDB's here: that renumbers the series and is left to a manual refresh.
 */
async function buildAlternatePlan(
	row: SeriesRow,
	ordering: EpisodeOrdering,
	tmdbSeries: TVShowDetails,
	storedEpisodes: StoredEpisode[],
	language: string | null
): Promise<SeriesEpisodePlan | null> {
	const external = isExternalOrderingSource(ordering.source);
	if (external) {
		// An external plan costs one request per season, so ask for it only
		// once an episode we do not have has aired (see the filter below).
		const last = tmdbSeries.last_episode_to_air;
		if (!last || indexStoredEpisodes(storedEpisodes).hasTmdbId(last.id)) return null;
	}

	// Same clock as the mapping behind the plan, read before it is built.
	const today = new Date().toISOString().slice(0, 10);
	const resolution = await resolveEpisodeOrderingPlan({
		seriesId: row.id,
		tmdbId: row.tmdbId,
		stored: ordering,
		selection: 'stored-only',
		externalIds: { tvdbId: row.tvdbId, imdbId: row.imdbId, tvmazeId: row.tvmazeId },
		language
	});
	if (resolution.tvmazeId && resolution.tvmazeId !== row.tvmazeId) {
		await db.update(series).set({ tvmazeId: resolution.tvmazeId }).where(eq(series.id, row.id));
	}
	if (resolution.kind !== 'alternate-ordering') {
		logger.warn(
			{ seriesId: row.id, ordering: describeOrdering(ordering), resolution: resolution.kind },
			'[NewEpisodes] Stored ordering cannot be used; not adding episodes'
		);
		return null;
	}
	if (!external) return resolution.plan;

	// Upcoming episodes the external source does not list yet only have a
	// provisional number in the plan. Rows are never renumbered here, so wait
	// until they have aired: the mapping then insists on the source's number.
	return {
		seasons: resolution.plan.seasons,
		episodes: resolution.plan.episodes.filter(
			(ep) => ep.seasonNumber === 0 || isAiredEpisode(ep.airDate, today)
		)
	};
}

/**
 * Insert what the plan has and the series does not. Everything the decision
 * depends on is read inside the transaction: the plan took network time, and
 * the user may have changed a flag or the ordering meanwhile.
 */
function insertNewRowsIn(
	tx: TxLike,
	seriesId: string,
	ordering: EpisodeOrdering,
	plan: SeriesEpisodePlan
): NewEpisodesResult {
	const row = tx.select().from(series).where(eq(series.id, seriesId)).get();
	if (!row) return NOTHING_ADDED;
	if (!sameOrdering(orderingFromColumns(row.episodeOrdering, row.episodeGroupId), ordering)) {
		return NOTHING_ADDED;
	}

	const storedSeasonMonitored = new Map(
		tx
			.select({ seasonNumber: seasons.seasonNumber, monitored: seasons.monitored })
			.from(seasons)
			.where(eq(seasons.seriesId, seriesId))
			.all()
			.map((season) => [season.seasonNumber, season.monitored ?? false])
	);
	const storedEpisodes = tx
		.select(storedEpisodeColumns)
		.from(episodes)
		.where(eq(episodes.seriesId, seriesId))
		.all();
	const stored = indexStoredEpisodes(storedEpisodes);

	// Whether new episodes of a season are wanted, decided on the rows from
	// before this run. The flag of a stored season is not enough: it is also set
	// where only single episodes were chosen (the pilot, a request for one
	// episode). The newest episode tells whether the season is being followed.
	const newestStored = (seasonNumber: number): StoredEpisode | null =>
		storedEpisodes
			.filter((ep) => ep.seasonNumber === seasonNumber)
			.reduce<StoredEpisode | null>(
				(best, ep) => (best && best.episodeNumber > ep.episodeNumber ? best : ep),
				null
			);
	// A season that is on although its newest episode is off: only single
	// episodes of the series were chosen. A pilot add flags every season it
	// knows, so the flag of a season without episodes means nothing then.
	const onlyEpisodesChosen = [...storedSeasonMonitored].some(
		([seasonNumber, monitored]) => monitored && newestStored(seasonNumber)?.monitored === false
	);
	const isFollowed = (seasonNumber: number): boolean => {
		const seasonMonitored = storedSeasonMonitored.get(seasonNumber);
		if (seasonMonitored === undefined) {
			return row.monitorNewItems === 'all' && (seasonNumber !== 0 || row.monitorSpecials === true);
		}
		const newest = newestStored(seasonNumber);
		return seasonMonitored && (newest ? newest.monitored === true : !onlyEpisodesChosen);
	};
	const followed = new Map(
		plan.seasons.map((season) => [season.seasonNumber, isFollowed(season.seasonNumber)])
	);

	const catchUpDate = new Date();
	catchUpDate.setDate(catchUpDate.getDate() - CATCH_UP_AGE_DAYS);
	const catchUpBefore = toDateString(catchUpDate);
	const isCatchUp = (ep: { airDate?: string | null }) =>
		Boolean(ep.airDate) && ep.airDate! < catchUpBefore;

	const newEpisodes = plan.episodes
		.filter(
			(ep) =>
				followed.has(ep.seasonNumber) && !stored.has(ep.tmdbId, ep.seasonNumber, ep.episodeNumber)
		)
		.map((ep) => ({ ...ep, monitored: followed.get(ep.seasonNumber) === true && !isCatchUp(ep) }));
	const addedSeasonNumbers = new Set(newEpisodes.map((ep) => ep.seasonNumber));

	// A new season without any new episode is either announced without episodes
	// (worth a row) or holds only episodes we store under another number.
	const filledSeasonNumbers = new Set(plan.episodes.map((ep) => ep.seasonNumber));
	const newSeasons = plan.seasons
		.filter(
			(season) =>
				!storedSeasonMonitored.has(season.seasonNumber) &&
				(addedSeasonNumbers.has(season.seasonNumber) ||
					!filledSeasonNumbers.has(season.seasonNumber))
		)
		.map((season) => {
			const added = newEpisodes.filter((ep) => ep.seasonNumber === season.seasonNumber);
			const onlyCatchUp = added.length > 0 && added.every(isCatchUp);
			return {
				...season,
				monitored: followed.get(season.seasonNumber) === true && !onlyCatchUp
			};
		});
	if (newSeasons.length === 0 && newEpisodes.length === 0) return NOTHING_ADDED;

	// Without `wipe` existing rows win every conflict, so the stored seasons can
	// be passed along; an empty season list would skip the episodes.
	const storedSeasons = plan.seasons.filter((season) =>
		storedSeasonMonitored.has(season.seasonNumber)
	);
	persistEpisodePlanIn(
		tx,
		seriesId,
		{ seasons: [...storedSeasons, ...newSeasons], episodes: newEpisodes },
		{ wipe: false }
	);

	return {
		seasonsAdded: newSeasons.length,
		episodesAdded: newEpisodes.length,
		catchUpEpisodes: newEpisodes.filter(
			(ep) => followed.get(ep.seasonNumber) === true && isCatchUp(ep)
		).length
	};
}

/**
 * Add the seasons and episodes TMDB lists by now and the library does not have.
 *
 * Call it before the fresh status is stored: a series that has just ended gets
 * one last pass, because its final episodes may be listed together with the
 * status change.
 *
 * TMDB requests: none when the details show nothing new, otherwise one per
 * incomplete season. A TMDB episode group costs one request, an external
 * ordering one per season plus the source's own, only after a new episode aired.
 */
export async function addNewEpisodes(
	seriesId: string,
	tmdbSeries: TVShowDetails,
	language: string | null
): Promise<NewEpisodesResult> {
	const [row] = await db.select().from(series).where(eq(series.id, seriesId));
	if (!row) return NOTHING_ADDED;
	if (!isContinuing(row.status) && !isContinuing(tmdbSeries.status)) return NOTHING_ADDED;

	const storedSeasonNumbers = new Set(
		(
			await db
				.select({ seasonNumber: seasons.seasonNumber })
				.from(seasons)
				.where(eq(seasons.seriesId, seriesId))
		).map((season) => season.seasonNumber)
	);
	const storedEpisodes = await db
		.select(storedEpisodeColumns)
		.from(episodes)
		.where(eq(episodes.seriesId, seriesId));

	const ordering = orderingFromColumns(row.episodeOrdering, row.episodeGroupId);
	let plan: SeriesEpisodePlan | null;
	if (ordering.source === 'tmdb') {
		const incomplete = findIncompleteSeasons(tmdbSeries, storedSeasonNumbers, storedEpisodes);
		if (incomplete.size === 0) return NOTHING_ADDED;
		const built = await buildDefaultOrderingPlan({
			seriesId,
			seasonsSummary: (tmdbSeries.seasons ?? []).filter((s) => incomplete.has(s.season_number)),
			fetchSeason: async (seasonNumber) => {
				try {
					return await tmdb.getSeason(row.tmdbId, seasonNumber, language);
				} catch (err) {
					logger.warn(
						{ err, seriesId, title: row.title, seasonNumber },
						'[NewEpisodes] Season could not be fetched; trying again on the next run'
					);
					return null;
				}
			},
			// Decided against the stored rows when the plan is written.
			assignSeasonMonitored: () => false,
			assignEpisodeMonitored: () => false,
			paceMs: SEASON_FETCH_PACE_MS
		});
		// Leave out a season whose episodes did not arrive: how a new season is
		// stored depends on them. One that is announced without any is complete.
		const failed = new Set(built.failedSeasonNumbers);
		plan = {
			seasons: built.plan.seasons.filter(
				(season) => !failed.has(season.seasonNumber) || season.episodeCount === 0
			),
			episodes: built.plan.episodes
		};
	} else {
		plan = await buildAlternatePlan(row, ordering, tmdbSeries, storedEpisodes, language);
	}
	if (!plan) return NOTHING_ADDED;

	// A manual refresh rebuilds from its own snapshot and adds the rows itself.
	if (isSeriesRefreshing(seriesId)) return NOTHING_ADDED;

	const newRows = plan;
	const result = db.transaction((tx) => insertNewRowsIn(tx, seriesId, ordering, newRows));
	if (result.seasonsAdded > 0 || result.episodesAdded > 0) {
		await refreshEpisodeCounts(seriesId);
		logger.info({ seriesId, title: row.title, ...result }, '[NewEpisodes] Added new episodes');
		libraryMediaEvents.emitSeriesUpdated(seriesId);
	}
	return result;
}
