/**
 * Single authority for rebuilding a series' seasons and episodes.
 *
 * Add, edit, and refresh each used to hand-roll the same rebuild against
 * unvalidated TMDB episode-group data with bare bulk inserts and no
 * transaction. TMDB groups are community content of wildly varying quality,
 * and every failure mode was silent: an empty group added the series with
 * zero seasons/episodes, one duplicate episode key aborted the whole
 * episode insert after the seasons had committed, and a transient TMDB 404
 * on refresh silently renumbered the series and relabelled its files.
 *
 * Contract, enforced here in one place:
 *  1. Ordering data is untrusted. A TMDB episode group or external
 *     numbering whose plan is empty or contains duplicate (season, episode)
 *     keys is rejected in favour of default TMDB ordering - the plan is never
 *     written as-is.
 *  2. Scheme stability. Refreshes pass `selection: 'stored-only'`: the
 *     stored scheme is never silently swapped. A stored ordering that cannot
 *     be used right now resolves to 'ordering-unavailable' so the caller can
 *     skip the rebuild (keeping the current numbering) instead of renumbering.
 *  3. Writes are atomic. Wipe and insert share one transaction, so a
 *     failure can never strand a half-rebuilt series.
 */

import { eq, inArray } from 'drizzle-orm';

import { db } from '#lib/server/db/index.js';
import { episodeFiles, episodes, seasons } from '#lib/server/db/schema.js';
import { tmdb } from '#lib/server/tmdb.js';
import {
	autoSelectEpisodeGroup,
	buildSeasonsAndEpisodesFromGroup,
	findPlanConflicts
} from '#lib/server/metadata/EpisodeGroupService.js';
import { resolveExternalOrderingPlan } from '#lib/server/metadata/ordering/external-ordering.js';
import {
	describeOrdering,
	isExternalOrderingSource,
	type DefaultEpisodeOrdering,
	type EpisodeOrdering,
	type SeriesExternalIds
} from '#lib/server/metadata/ordering/types.js';
import {
	findMoved,
	isMisnumbered,
	isNumberedLikeFiles,
	type FileEpisode,
	type ListedEpisode
} from '#lib/server/metadata/file-numbering.js';
import type { EpisodeGroup, Season } from '#lib/types/tmdb.js';
import { createChildLogger } from '#lib/logging/index.js';

const logger = createChildLogger({ module: 'SeriesEpisodePlan', logDomain: 'system' });

type TxCallback = Parameters<typeof db.transaction>[0];
type TxLike = Parameters<TxCallback>[0];

/** Where TMDB itself lists an episode, by TMDB episode id. */
export type TmdbEpisodeNumbering = Map<number, { seasonNumber: number; episodeNumber: number }>;

/** A rebuild plan: rows ready to insert, without season/episode IDs. */
export interface SeriesEpisodePlan {
	seasons: (typeof seasons.$inferInsert)[];
	episodes: (typeof episodes.$inferInsert)[];
	/**
	 * Only on the plan of an alternate ordering, and not stored: TMDB's own
	 * season and episode number of each plan episode. A series add needs it
	 * to apply a season or episode selection, which callers make in TMDB's
	 * numbering before the series exists.
	 */
	tmdbNumbering?: TmdbEpisodeNumbering;
}

/** Why an alternate-ordering plan was rejected in favour of default TMDB ordering. */
export type GroupFallbackReason =
	| 'group-empty'
	| 'group-numbering-conflict'
	| 'no-suitable-group'
	/** The auto-selected group lacks episodes TMDB's default listing has. */
	| 'group-incomplete'
	/** The auto-selected group does not have the episodes under the numbers of the files. */
	| 'group-not-as-files'
	/** The series cannot be found on the stored external source any more. */
	| 'external-not-found';

/** An ordering that needs a plan of its own (TMDB order is built by buildDefaultOrderingPlan). */
export type AlternateEpisodeOrdering = Exclude<EpisodeOrdering, { source: 'tmdb' }>;

export type EpisodePlanResolution =
	| {
			kind: 'alternate-ordering';
			ordering: AlternateEpisodeOrdering;
			plan: SeriesEpisodePlan;
			/** TVmaze id found by lookup while resolving; callers persist it. */
			tvmazeId?: number;
			/** Files of the caller that get another episode than TMDB's own listing has for them. */
			movedFiles?: FileEpisode[];
	  }
	| { kind: 'default-ordering'; fallbackReason?: GroupFallbackReason; tvmazeId?: number }
	/** Stored ordering unusable for now under 'stored-only': caller must keep the current rows. */
	| { kind: 'ordering-unavailable'; tvmazeId?: number };

export interface ResolveEpisodePlanOptions {
	seriesId: string;
	tmdbId: number;
	/** Ordering persisted on the series row (see orderingFromColumns). */
	stored: EpisodeOrdering;
	/**
	 * 'auto' may pick an ordering when the series has none yet (series add).
	 * 'stored-only' never changes the scheme (refresh).
	 */
	selection: 'auto' | 'stored-only';
	/**
	 * Under 'auto', the owning library's default ordering. An external
	 * ordering is tried first and, when it cannot serve the series, the usual
	 * TMDB episode-group auto-selection applies.
	 */
	preferredOrdering?: DefaultEpisodeOrdering | null;
	/**
	 * Under 'auto', the episodes as the files of the caller are numbered, for
	 * an import of another application's library, and how to read TMDB's own
	 * listing (null when it cannot be read). A group is then only taken when
	 * it has the episodes under those numbers and the listing has not.
	 */
	files?: { episodes: FileEpisode[]; loadListing: () => Promise<ListedEpisode[] | null> };
	/**
	 * Under 'auto', the number of regular (non-special) episodes in TMDB's
	 * default listing. A group holding fewer of them is not auto-selected.
	 */
	defaultEpisodeCount?: number;
	/** Ids external sources need to find the series. */
	externalIds?: SeriesExternalIds;
	/** TMDB language for the episode text of external-ordering plans. */
	language?: string | null;
}

/** Why a specific ordering could not produce a plan. */
export type OrderingPlanFailureReason =
	| 'fetch-failed'
	| GroupFallbackReason
	/** External numbering does not line up with TMDB's episodes (see mapExternalOrdering). */
	| 'ordering-mismatch';

interface EvaluatedGroupPlan {
	plan: SeriesEpisodePlan | null;
	reason?: 'group-empty' | 'group-numbering-conflict';
}

function evaluatePlan(
	seriesId: string,
	ordering: AlternateEpisodeOrdering,
	plan: SeriesEpisodePlan
): EvaluatedGroupPlan {
	if (plan.seasons.length === 0 || plan.episodes.length === 0) {
		return { plan: null, reason: 'group-empty' };
	}
	const conflicts = findPlanConflicts(plan.episodes);
	if (conflicts.length > 0) {
		logger.warn(
			{ seriesId, ordering: describeOrdering(ordering), conflicts },
			'[SeriesEpisodePlan] Ordering carries duplicate season/episode keys; rejecting it'
		);
		return { plan: null, reason: 'group-numbering-conflict' };
	}
	return { plan };
}

function groupToPlan(seriesId: string, group: EpisodeGroup): SeriesEpisodePlan {
	const { seasonValues, episodeValues } = buildSeasonsAndEpisodesFromGroup(seriesId, group);
	const tmdbNumbering: TmdbEpisodeNumbering = new Map(
		group.groups.flatMap((g) =>
			g.episodes.map((ep) => [
				ep.id,
				{ seasonNumber: ep.season_number, episodeNumber: ep.episode_number }
			])
		)
	);
	return { seasons: seasonValues, episodes: episodeValues, tmdbNumbering };
}

/**
 * How many regular (non-special) episodes of TMDB's default listing a group
 * plan holds. Community groups go stale: one that stops at an older season
 * hides every episode after it, and nothing brings them back until someone
 * edits the group on TMDB.
 */
function countRegularEpisodes(plan: SeriesEpisodePlan): number | null {
	if (!plan.tmdbNumbering) return null;
	let count = 0;
	for (const numbering of plan.tmdbNumbering.values()) {
		if (numbering.seasonNumber > 0) count++;
	}
	return count;
}

export type ValidatedOrderingPlanResult =
	| { ok: true; ordering: AlternateEpisodeOrdering; plan: SeriesEpisodePlan; tvmazeId?: number }
	| { ok: false; reason: OrderingPlanFailureReason; tvmazeId?: number };

/**
 * Fetch one specific ordering and validate its plan - no fallbacks, no
 * auto-selection. Used for explicit user choices (the edit modal) and as
 * the building block of {@link resolveEpisodeOrderingPlan}.
 */
export async function fetchValidatedOrderingPlan(
	seriesId: string,
	ordering: AlternateEpisodeOrdering,
	context: { tmdbId: number; externalIds?: SeriesExternalIds; language?: string | null }
): Promise<ValidatedOrderingPlanResult> {
	if (ordering.source !== 'tmdb_group') {
		const result = await resolveExternalOrderingPlan({
			seriesId,
			tmdbId: context.tmdbId,
			source: ordering.source,
			ids: context.externalIds ?? {},
			language: context.language
		});
		if (!result.ok) return { ok: false, reason: result.reason, tvmazeId: result.tvmazeId };
		const evaluated = evaluatePlan(seriesId, ordering, result.plan);
		if (!evaluated.plan) {
			return { ok: false, reason: evaluated.reason ?? 'group-empty', tvmazeId: result.tvmazeId };
		}
		return { ok: true, ordering, plan: evaluated.plan, tvmazeId: result.tvmazeId };
	}

	try {
		const group = await tmdb.getEpisodeGroup(ordering.groupId);
		const evaluated = evaluatePlan(seriesId, ordering, groupToPlan(seriesId, group));
		if (evaluated.plan) {
			return { ok: true, ordering, plan: evaluated.plan };
		}
		return { ok: false, reason: evaluated.reason ?? 'group-empty' };
	} catch (err) {
		logger.warn(
			{
				seriesId,
				groupId: ordering.groupId,
				err: err instanceof Error ? err.message : String(err)
			},
			'[SeriesEpisodePlan] Episode group could not be fetched from TMDB'
		);
		return { ok: false, reason: 'fetch-failed' };
	}
}

/**
 * Failures that say nothing about the stored ordering itself: the source
 * was unreachable, or (for an external ordering) TMDB and the source are
 * momentarily out of step - typically a new episode one side lists first.
 * A refresh keeps the current numbering through these instead of
 * renumbering the series to TMDB's default.
 */
function isTransientPlanFailure(
	reason: OrderingPlanFailureReason
): reason is 'fetch-failed' | 'ordering-mismatch' {
	return reason === 'fetch-failed' || reason === 'ordering-mismatch';
}

/**
 * Decide the ordering scheme for a series and produce its plan. Network
 * only - nothing is written; hand the plan to {@link persistEpisodePlan}.
 */
export async function resolveEpisodeOrderingPlan(
	options: ResolveEpisodePlanOptions
): Promise<EpisodePlanResolution> {
	const stored = options.stored;
	const context = {
		tmdbId: options.tmdbId,
		externalIds: options.externalIds,
		language: options.language
	};
	let tvmazeId: number | undefined;

	if (stored.source !== 'tmdb') {
		const result = await fetchValidatedOrderingPlan(options.seriesId, stored, context);
		tvmazeId = result.tvmazeId;
		if (result.ok) {
			return { kind: 'alternate-ordering', ordering: stored, plan: result.plan, tvmazeId };
		}
		if (!isTransientPlanFailure(result.reason)) {
			logger.warn(
				{ seriesId: options.seriesId, ordering: describeOrdering(stored), reason: result.reason },
				'[SeriesEpisodePlan] Stored ordering is unusable; falling back to default TMDB ordering'
			);
			return { kind: 'default-ordering', fallbackReason: result.reason, tvmazeId };
		}
		if (options.selection === 'stored-only') {
			// A transient failure must not renumber the series and relabel
			// its files. The caller keeps the current rows.
			logger.warn(
				{ seriesId: options.seriesId, ordering: describeOrdering(stored), reason: result.reason },
				'[SeriesEpisodePlan] Stored ordering cannot be used right now; keeping current numbering'
			);
			return { kind: 'ordering-unavailable', tvmazeId };
		}
		logger.warn(
			{ ordering: describeOrdering(stored) },
			'[SeriesEpisodePlan] Stored ordering no longer available, re-selecting'
		);
	} else if (options.selection === 'stored-only') {
		// Refreshing a default-ordering series stays default ordering - never
		// let a refresh introduce a scheme the user did not choose.
		return { kind: 'default-ordering' };
	}

	// Auto-selection (series add). The library's external default comes
	// first; a source that cannot serve this series leaves the TMDB
	// auto-selection below to decide, exactly as before the default existed.
	const preferred = options.preferredOrdering;
	if (isExternalOrderingSource(preferred)) {
		const ordering: AlternateEpisodeOrdering = { source: preferred };
		const result = await fetchValidatedOrderingPlan(options.seriesId, ordering, context);
		tvmazeId = result.tvmazeId ?? tvmazeId;
		if (result.ok) {
			return { kind: 'alternate-ordering', ordering, plan: result.plan, tvmazeId };
		}
		logger.info(
			{ seriesId: options.seriesId, source: preferred, reason: result.reason },
			'[SeriesEpisodePlan] Library default ordering cannot serve this series; using TMDB selection'
		);
	}

	const { files } = options;
	const listing = (await files?.loadListing()) ?? [];
	if (files && (listing.length === 0 || !isMisnumbered(files.episodes, listing))) {
		return { kind: 'default-ordering', tvmazeId };
	}

	try {
		const groupsResponse = await tmdb.getEpisodeGroups(options.tmdbId);
		const autoSelected = autoSelectEpisodeGroup(groupsResponse.results);
		if (!autoSelected) {
			return { kind: 'default-ordering', fallbackReason: 'no-suitable-group', tvmazeId };
		}
		const ordering: AlternateEpisodeOrdering = { source: 'tmdb_group', groupId: autoSelected.id };
		const result = await fetchValidatedOrderingPlan(options.seriesId, ordering, context);
		if (result.ok) {
			const held = countRegularEpisodes(result.plan);
			const listed = options.defaultEpisodeCount;
			if (held !== null && listed !== undefined && held < listed) {
				logger.warn(
					{ seriesId: options.seriesId, groupId: autoSelected.id, held, listed },
					'[SeriesEpisodePlan] Auto-selected episode group lacks episodes of the default listing; using default TMDB ordering'
				);
				return { kind: 'default-ordering', fallbackReason: 'group-incomplete', tvmazeId };
			}
			if (files && !isNumberedLikeFiles(files.episodes, result.plan.episodes, listing)) {
				return { kind: 'default-ordering', fallbackReason: 'group-not-as-files', tvmazeId };
			}
			const withFile = files?.episodes.filter(({ hasFile }) => hasFile !== false);
			const movedFiles = withFile && findMoved(withFile, result.plan.episodes, listing);
			return { kind: 'alternate-ordering', ordering, plan: result.plan, tvmazeId, movedFiles };
		}
		const reason: GroupFallbackReason =
			result.reason === 'group-empty' || result.reason === 'group-numbering-conflict'
				? result.reason
				: 'no-suitable-group';
		logger.warn(
			{ seriesId: options.seriesId, groupId: autoSelected.id, reason },
			'[SeriesEpisodePlan] Auto-selected episode group is unusable; using default TMDB ordering'
		);
		return { kind: 'default-ordering', fallbackReason: reason, tvmazeId };
	} catch (err) {
		logger.warn(
			{ tmdbId: options.tmdbId, err: err instanceof Error ? err.message : String(err) },
			'[SeriesEpisodePlan] Failed to fetch episode groups, using default TMDB ordering'
		);
		return { kind: 'default-ordering', fallbackReason: 'no-suitable-group', tvmazeId };
	}
}

export interface SeasonSummaryInput {
	season_number: number;
	name?: string | null;
	overview?: string | null;
	poster_path?: string | null;
	air_date?: string | null;
	episode_count?: number | null;
}

export interface DefaultOrderingPlanOptions {
	seriesId: string;
	seasonsSummary: SeasonSummaryInput[];
	/** Fetches one season's full episode list; return null to count as failed. */
	fetchSeason(seasonNumber: number): Promise<Season | null>;
	assignSeasonMonitored(seasonNumber: number, isSpecials: boolean): boolean;
	assignEpisodeMonitored(input: {
		seasonNumber: number;
		episodeNumber: number;
		airDate: string | null;
		seasonMonitored: boolean;
	}): boolean;
	/** Pause between season fetches to stay gentle with TMDB (default 0). */
	paceMs?: number;
}

export interface DefaultOrderingPlanResult {
	plan: SeriesEpisodePlan;
	/**
	 * Seasons whose episode list could not be fetched. The season row is
	 * still created (a later refresh fills it), but callers should surface
	 * these instead of letting the gap go unnoticed.
	 */
	failedSeasonNumbers: number[];
}

/**
 * Build a default TMDB-ordering plan. Network only - per-season fetches
 * happen here, before any destructive write, so a TMDB outage can never
 * leave the series wiped.
 */
export async function buildDefaultOrderingPlan(
	options: DefaultOrderingPlanOptions
): Promise<DefaultOrderingPlanResult> {
	const plan: SeriesEpisodePlan = { seasons: [], episodes: [] };
	const failedSeasonNumbers: number[] = [];

	for (const summary of options.seasonsSummary) {
		const isSpecials = summary.season_number === 0;
		const seasonMonitored = options.assignSeasonMonitored(summary.season_number, isSpecials);

		plan.seasons.push({
			seriesId: options.seriesId,
			seasonNumber: summary.season_number,
			name: summary.name ?? `Season ${summary.season_number}`,
			overview: summary.overview ?? null,
			posterPath: summary.poster_path ?? null,
			airDate: summary.air_date ?? null,
			monitored: seasonMonitored,
			episodeCount: summary.episode_count ?? 0,
			episodeFileCount: 0
		});

		let season: Season | null;
		try {
			season = await options.fetchSeason(summary.season_number);
		} catch {
			season = null;
		}

		if (season?.episodes && season.episodes.length > 0) {
			for (const ep of season.episodes) {
				plan.episodes.push({
					seriesId: options.seriesId,
					seasonNumber: ep.season_number,
					tmdbId: ep.id,
					episodeNumber: ep.episode_number,
					title: ep.name,
					overview: ep.overview,
					airDate: ep.air_date,
					runtime: ep.runtime,
					monitored: options.assignEpisodeMonitored({
						seasonNumber: ep.season_number,
						episodeNumber: ep.episode_number,
						airDate: ep.air_date ?? null,
						seasonMonitored
					}),
					hasFile: false
				});
			}
		} else {
			failedSeasonNumbers.push(summary.season_number);
		}

		if (options.paceMs && options.paceMs > 0) {
			await new Promise((resolve) => setTimeout(resolve, options.paceMs));
		}
	}

	return { plan, failedSeasonNumbers };
}

/**
 * Rows per episode INSERT statement. The episodes table has under 20 columns,
 * so 500 rows stays well below SQLite's 32,766 bound-variable limit.
 */
const EPISODE_INSERT_BATCH_SIZE = 500;

/**
 * Insert episode rows in batches. One multi-row INSERT binds a variable per
 * column per row, and long-running daily shows (thousands of episodes) blow
 * past SQLite's bound-variable limit ("too many SQL variables"). The batches
 * share the caller's transaction, so the write still commits or fails whole.
 */
function insertEpisodesBatchedIn(tx: TxLike, rows: (typeof episodes.$inferInsert)[]): void {
	for (let i = 0; i < rows.length; i += EPISODE_INSERT_BATCH_SIZE) {
		tx.insert(episodes)
			.values(rows.slice(i, i + EPISODE_INSERT_BATCH_SIZE))
			.onConflictDoNothing()
			.run();
	}
}

/** Existing episode row: its identity plus the numbering a rebuild may change. */
interface ExistingEpisode {
	id: string;
	tmdbId: number | null;
	seasonNumber: number;
	episodeNumber: number;
}

/**
 * Season number a moved episode is parked at while a rebuild runs.
 *
 * A renumbering hands rows keys other rows still hold (S01E02 becomes S02E01
 * while the old S02E01 is still live), and `idx_episodes_unique_number` will
 * not tolerate that in any order. Parking every moved row outside plan
 * numbering first makes the final assignment collision-free.
 */
const EPISODE_PARK_SEASON_OFFSET = 100000;

/** Columns a rebuild must never take from the plan. */
const PRESERVED_EPISODE_COLUMNS = new Set(['id', 'seriesId', 'hasFile']);

/**
 * Drop `undefined` values: a plan has no opinion on columns it omits, and the
 * row it updates may hold state the plan must not erase (`absoluteEpisodeNumber`,
 * `tvdbId`, ...).
 */
function definedPlanColumns(row: Record<string, unknown>): Record<string, unknown> {
	return Object.fromEntries(
		Object.entries(row).filter(
			([key, value]) => value !== undefined && !PRESERVED_EPISODE_COLUMNS.has(key)
		)
	);
}

/**
 * Drop file links that point at episodes the series no longer has.
 *
 * `episode_files.episode_ids` is a JSON array, so no foreign key cleans it up
 * when an episode row goes away; a dead id there makes the file collapse to a
 * null-episode row and warns on every reconciliation.
 */
function pruneEpisodeFileLinksIn(tx: TxLike, seriesId: string): void {
	const surviving = new Set(
		tx
			.select({ id: episodes.id })
			.from(episodes)
			.where(eq(episodes.seriesId, seriesId))
			.all()
			.map((episode) => episode.id)
	);

	const links = tx
		.select({ id: episodeFiles.id, episodeIds: episodeFiles.episodeIds })
		.from(episodeFiles)
		.where(eq(episodeFiles.seriesId, seriesId))
		.all();

	let pruned = 0;
	for (const link of links) {
		const ids = link.episodeIds ?? [];
		if (ids.length === 0) continue;
		const kept = ids.filter((id) => surviving.has(id));
		if (kept.length === ids.length) continue;
		tx.update(episodeFiles).set({ episodeIds: kept }).where(eq(episodeFiles.id, link.id)).run();
		pruned++;
	}

	if (pruned > 0) {
		logger.info(
			{ seriesId, pruned },
			'[SeriesEpisodePlan] Dropped file links to episodes the new scheme no longer contains'
		);
	}
}

/**
 * Replace a series' seasons and episodes with `plan`, keeping the row identity
 * of every episode the plan still contains.
 *
 * The rebuild used to delete every row and insert replacements, which handed
 * each episode a fresh UUID. Everything that references an episode - the
 * `episode_files.episode_ids` JSON, subtitles, monitoring history, the subtitle
 * blacklist, per-episode subtitle overrides, the auto-search pause/failure
 * state - then either dangled or was cascade-deleted by a metadata operation
 * that was not supposed to touch any of it. Episode identity is TMDB's own
 * episode id, which does not change when a group renumbers the series, so a
 * matching row is updated in place and only episodes the scheme dropped are
 * deleted.
 */
function rebuildSeasonsAndEpisodesIn(
	tx: TxLike,
	seriesId: string,
	plan: SeriesEpisodePlan,
	preservedSeasonNumbers: Set<number>
): void {
	// Seasons first: a renumbered episode may land in a season that does not
	// exist yet, and season rows are referenced by episodes.season_id.
	const existingSeasons = tx
		.select({ id: seasons.id, seasonNumber: seasons.seasonNumber })
		.from(seasons)
		.where(eq(seasons.seriesId, seriesId))
		.all();
	const plannedSeasonNumbers = new Set(plan.seasons.map((seasonRow) => seasonRow.seasonNumber));
	const seasonIdByNumber = new Map<number, string>();

	for (const seasonRow of plan.seasons) {
		const existing = existingSeasons.find((s) => s.seasonNumber === seasonRow.seasonNumber);
		if (existing) {
			tx.update(seasons)
				.set({ ...seasonRow, seriesId })
				.where(eq(seasons.id, existing.id))
				.run();
			seasonIdByNumber.set(seasonRow.seasonNumber, existing.id);
			continue;
		}
		const inserted = tx
			.insert(seasons)
			.values({ ...seasonRow, seriesId })
			.returning({ id: seasons.id })
			.get();
		seasonIdByNumber.set(seasonRow.seasonNumber, inserted.id);
	}

	const existingEpisodes: ExistingEpisode[] = tx
		.select({
			id: episodes.id,
			tmdbId: episodes.tmdbId,
			seasonNumber: episodes.seasonNumber,
			episodeNumber: episodes.episodeNumber
		})
		.from(episodes)
		.where(eq(episodes.seriesId, seriesId))
		.all();

	const byTmdbId = new Map<number, ExistingEpisode>();
	const byNumber = new Map<string, ExistingEpisode>();
	const numberKey = (seasonNumber: number, episodeNumber: number) =>
		`${seasonNumber}:${episodeNumber}`;
	for (const episode of existingEpisodes) {
		if (episode.tmdbId !== null) byTmdbId.set(episode.tmdbId, episode);
		byNumber.set(numberKey(episode.seasonNumber, episode.episodeNumber), episode);
	}

	// TMDB's episode id is the identity that survives a renumbering; the
	// (season, episode) key is the fallback for rows that carry none.
	const claimed = new Set<string>();
	const updates: Array<{ existing: ExistingEpisode; row: SeriesEpisodePlan['episodes'][number] }> =
		[];
	const inserts: SeriesEpisodePlan['episodes'] = [];
	for (const row of plan.episodes) {
		const match =
			(row.tmdbId !== null && row.tmdbId !== undefined ? byTmdbId.get(row.tmdbId) : undefined) ??
			byNumber.get(numberKey(row.seasonNumber, row.episodeNumber));
		if (match && !claimed.has(match.id)) {
			claimed.add(match.id);
			updates.push({ existing: match, row });
		} else {
			inserts.push(row);
		}
	}

	for (const { existing, row } of updates) {
		if (
			existing.seasonNumber === row.seasonNumber &&
			existing.episodeNumber === row.episodeNumber
		) {
			continue;
		}
		tx.update(episodes)
			.set({ seasonNumber: existing.seasonNumber + EPISODE_PARK_SEASON_OFFSET })
			.where(eq(episodes.id, existing.id))
			.run();
	}

	// Episodes the scheme no longer contains. Their subtitles, monitoring
	// history and blacklist rows go with them through the FK cascades - the
	// same intent as the old wipe, now scoped to rows that actually vanish.
	// A season TMDB could not serve is not an empty season: its existing
	// episodes are kept, or a transient 404 during a refresh would delete the
	// season's rows and every link, override and subtitle attached to them.
	const staleIds = existingEpisodes
		.filter(
			(episode) => !claimed.has(episode.id) && !preservedSeasonNumbers.has(episode.seasonNumber)
		)
		.map((episode) => episode.id);
	if (staleIds.length > 0) {
		tx.delete(episodes).where(inArray(episodes.id, staleIds)).run();
	}
	if (preservedSeasonNumbers.size > 0) {
		logger.info(
			{ seriesId, seasons: [...preservedSeasonNumbers] },
			'[SeriesEpisodePlan] Kept the episodes of seasons TMDB could not serve'
		);
	}

	for (const { existing, row } of updates) {
		tx.update(episodes)
			.set({
				...definedPlanColumns(row as Record<string, unknown>),
				seriesId,
				seasonId: seasonIdByNumber.get(row.seasonNumber) ?? null
			})
			.where(eq(episodes.id, existing.id))
			.run();
	}

	insertEpisodesBatchedIn(
		tx,
		inserts.map((row) => ({
			...row,
			seriesId,
			seasonId: seasonIdByNumber.get(row.seasonNumber) ?? null
		}))
	);

	const staleSeasonIds = existingSeasons
		.filter(
			(seasonRow) =>
				!plannedSeasonNumbers.has(seasonRow.seasonNumber) &&
				!preservedSeasonNumbers.has(seasonRow.seasonNumber)
		)
		.map((seasonRow) => seasonRow.id);
	if (staleSeasonIds.length > 0) {
		tx.delete(seasons).where(inArray(seasons.id, staleSeasonIds)).run();
	}

	pruneEpisodeFileLinksIn(tx, seriesId);
}

/**
 * Write a plan inside an existing transaction.
 *
 * `wipe: false` is the add path: the series has no rows yet, so the plan is
 * inserted as-is. `wipe: true` replaces the scheme (refresh, episode-group
 * change) and is applied by {@link rebuildSeasonsAndEpisodesIn}, which updates
 * the rows the plan still contains instead of recreating them. Either way the
 * write shares the caller's transaction, so a failure leaves the previous state
 * untouched instead of a half-rebuilt series. Plan rows are stamped with
 * `seriesId`, so plans may have been built with a provisional ID.
 */
export interface PersistEpisodePlanOptions {
	wipe: boolean;
	/**
	 * Seasons whose episode list the caller could not fetch. Their existing
	 * episodes survive the rebuild: a failed network call must never be able to
	 * delete rows (and with them the files, subtitles and per-episode state
	 * attached to those rows).
	 */
	preserveSeasonNumbers?: number[];
}

export function persistEpisodePlanIn(
	tx: TxLike,
	seriesId: string,
	plan: SeriesEpisodePlan,
	options: PersistEpisodePlanOptions
): void {
	if (options.wipe) {
		rebuildSeasonsAndEpisodesIn(tx, seriesId, plan, new Set(options.preserveSeasonNumbers ?? []));
		return;
	}

	if (plan.seasons.length === 0) {
		return;
	}

	tx.insert(seasons)
		.values(plan.seasons.map((s) => ({ ...s, seriesId })))
		.onConflictDoNothing()
		.run();
	// Plan rows do not carry season IDs; link them from the rows that now exist.
	const seasonRows = tx
		.select({ id: seasons.id, seasonNumber: seasons.seasonNumber })
		.from(seasons)
		.where(eq(seasons.seriesId, seriesId))
		.all();
	const seasonIdByNumber = new Map(seasonRows.map((s) => [s.seasonNumber, s.id]));
	const episodeRows = plan.episodes.map((ep) => ({
		...ep,
		seriesId,
		seasonId: seasonIdByNumber.get(ep.seasonNumber ?? Number.NaN) ?? null
	}));
	insertEpisodesBatchedIn(tx, episodeRows);
}

/** Convenience wrapper: run {@link persistEpisodePlanIn} in its own transaction. */
export function persistEpisodePlan(
	seriesId: string,
	plan: SeriesEpisodePlan,
	options: PersistEpisodePlanOptions
): void {
	db.transaction((tx) => {
		persistEpisodePlanIn(tx, seriesId, plan, options);
	});
}
