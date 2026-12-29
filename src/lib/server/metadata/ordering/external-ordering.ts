/**
 * External episode orderings (TVmaze, TVDB, IMDb via OMDb) laid over TMDB.
 *
 * TMDB stays the identity and metadata source: every episode row keeps its
 * TMDB episode id, title, overview and runtime. Only the season/episode
 * numbering is taken from the external source, so a show TMDB splits
 * differently from how it was released (Lupin: TMDB seasons 1-3, IMDb/TVmaze/
 * TVDB seasons 1-4) can be numbered the way releases are named.
 *
 * The provider-side show is found from ids the series already carries
 * (TVDB id, IMDb id, and a TVmaze id looked up once and kept), so the stored
 * ordering is just its source - see types.ts.
 */

import { tmdb } from '#lib/server/tmdb.js';
import { tvdbClient } from '#lib/server/providers/tvdb.js';
import { getTvmazeEpisodes, lookupTvmazeShowId } from '#lib/server/providers/tvmaze.js';
import { getOmdbEpisodes, isOmdbConfigured } from '#lib/server/providers/omdb.js';
import type { ProviderEpisode } from '#lib/server/providers/types.js';
import { createChildLogger } from '#lib/logging/index.js';
import type { Season } from '#lib/types/tmdb.js';
import type { TmdbEpisodeNumbering } from '#lib/server/metadata/series-episode-plan.js';
import type { episodes, seasons } from '#lib/server/db/schema.js';
import {
	EXTERNAL_ORDERING_SOURCES,
	type ExternalOrderingSource,
	type SeriesExternalIds
} from './types.js';

const logger = createChildLogger({ module: 'ExternalOrdering', logDomain: 'system' });

const SOURCE_LABELS: Record<ExternalOrderingSource, string> = {
	tvmaze: 'TVmaze',
	tvdb: 'TVDB (aired order)',
	imdb: 'IMDb (via OMDb)'
};

/** Air dates further apart than this count as a disagreement. */
const AIR_DATE_TOLERANCE_DAYS = 3;
/** Share of dated pairs allowed to disagree before the mapping is rejected. */
const AIR_DATE_DISAGREEMENT_RATIO = 0.1;
/** Share of the provider's aired episodes that must find a TMDB date to pair by date. */
const DATE_PAIRING_EXTERNAL_RATIO = 0.95;
/** Share of TMDB's air dates that must find a provider episode to pair by date. */
const DATE_PAIRING_TMDB_RATIO = 0.8;
/** Share of the provider's air dates that may hold more than one episode when pairing by date. */
const DATE_PAIRING_DOUBLE_RATIO = 0.05;

export function externalOrderingLabel(source: ExternalOrderingSource): string {
	return SOURCE_LABELS[source];
}

/** One TMDB episode, as much as an ordering plan needs of it. */
export interface TmdbEpisodeRef {
	id: number;
	seasonNumber: number;
	episodeNumber: number;
	name: string | null;
	overview: string | null;
	airDate: string | null;
	runtime: number | null;
}

export interface MappedEpisode {
	tmdb: TmdbEpisodeRef;
	seasonNumber: number;
	episodeNumber: number;
}

export type ExternalMappingResult =
	| { ok: true; mapped: MappedEpisode[] }
	| {
			ok: false;
			reason: 'no-external-episodes' | 'air-dates-disagree' | 'unmatched-aired-episodes';
			detail?: Record<string, unknown>;
	  };

function byNumbering<T extends { seasonNumber: number; episodeNumber: number }>(
	a: T,
	b: T
): number {
	return a.seasonNumber - b.seasonNumber || a.episodeNumber - b.episodeNumber;
}

function daysBetween(a: string, b: string): number | null {
	const first = Date.parse(a);
	const second = Date.parse(b);
	if (Number.isNaN(first) || Number.isNaN(second)) return null;
	return Math.abs(first - second) / 86_400_000;
}

/**
 * Pair by air date a show whose episodes TMDB splits into their segments.
 *
 * Crayon Shin-chan airs one episode of two or three stories a week. Releases,
 * TVDB and TVmaze number the broadcast, TMDB every story. Counting along both
 * lists can never line those up, but all stories of a broadcast share its
 * date. Each provider episode becomes one row, carried by its first segment;
 * the other segments get no row, as they are in the same file.
 *
 * Only done when it is unambiguous: most broadcasts have several TMDB episodes,
 * nearly every provider date has a single one, and nearly all dates are known
 * to both sides. On the few days with a double broadcast the stories are shared
 * out in order. TMDB episodes on a date the provider does not list are left
 * out: there is no number to give them, and they are picked up once the
 * provider lists the date.
 */
function pairSegmentsByAirDate(
	tmdbMain: TmdbEpisodeRef[],
	external: ProviderEpisode[],
	today: string
): MappedEpisode[] | null {
	if (external.length >= tmdbMain.length) return null;

	const externalByDate = groupByAirDate(external);
	const tmdbByDate = groupByAirDate(tmdbMain);
	const doubleDates = [...externalByDate.values()].filter((episodes) => episodes.length > 1).length;
	if (doubleDates > externalByDate.size * DATE_PAIRING_DOUBLE_RATIO) return null;

	const mapped: MappedEpisode[] = [];
	let airedPairs = 0;
	let splitDates = 0;
	let pairedDates = 0;
	for (const [date, broadcasts] of externalByDate) {
		const segments = tmdbByDate.get(date);
		if (!segments) continue;
		pairedDates++;
		if (date <= today) airedPairs++;
		if (segments.length > broadcasts.length) splitDates++;
		const rows = Math.min(broadcasts.length, segments.length);
		for (let i = 0; i < rows; i++) {
			mapped.push({
				tmdb: segments[Math.floor((i * segments.length) / rows)],
				seasonNumber: broadcasts[i].seasonNumber,
				episodeNumber: broadcasts[i].episodeNumber
			});
		}
	}

	const aired = (dates: Iterable<string>) => [...dates].filter((date) => date <= today).length;
	if (
		airedPairs === 0 ||
		splitDates * 2 <= pairedDates ||
		airedPairs < aired(externalByDate.keys()) * DATE_PAIRING_EXTERNAL_RATIO ||
		airedPairs < aired(tmdbByDate.keys()) * DATE_PAIRING_TMDB_RATIO
	) {
		return null;
	}
	return mapped;
}

/** Dated episodes by air date, each date in the order of the list. */
function groupByAirDate<T extends { airDate: string | null }>(episodes: T[]): Map<string, T[]> {
	const byDate = new Map<string, T[]>();
	for (const ep of episodes) {
		if (!ep.airDate) continue;
		const sameDate = byDate.get(ep.airDate);
		if (sameDate) sameDate.push(ep);
		else byDate.set(ep.airDate, [ep]);
	}
	return byDate;
}

/**
 * Pair TMDB's regular episodes with an external numbering.
 *
 * Both lists are walked in their own order: the n-th regular episode on TMDB
 * is the n-th regular episode on the provider. Air dates guard the pairing -
 * a merged double episode on one side shifts every later pair, which shows up
 * as dates drifting apart, and the mapping is rejected rather than renumbering
 * a series on a guess. Before giving up, a show TMDB lists in segments is
 * paired by date instead (see pairSegmentsByAirDate).
 *
 * Episodes only one side knows about:
 *  - External extras (announced elsewhere, not yet on TMDB) are ignored: no
 *    TMDB id, no row.
 *  - TMDB extras that have not aired yet continue the last external season,
 *    so a refresh can still add newly announced episodes; the next refresh
 *    renumbers them if the provider files them elsewhere.
 *  - A TMDB extra that has already aired means the two sources disagree on
 *    the episode count, and the mapping is rejected.
 *
 * Season 0 is not mapped here; specials keep TMDB's numbering.
 */
export function mapExternalOrdering(
	tmdbEpisodes: TmdbEpisodeRef[],
	externalEpisodes: ProviderEpisode[],
	today: string
): ExternalMappingResult {
	const tmdbMain = tmdbEpisodes.filter((ep) => ep.seasonNumber > 0).sort(byNumbering);

	const seen = new Set<string>();
	const external = externalEpisodes
		.filter((ep) => ep.seasonNumber > 0 && ep.episodeNumber > 0)
		.sort(byNumbering)
		.filter((ep) => {
			const key = `${ep.seasonNumber}x${ep.episodeNumber}`;
			if (seen.has(key)) return false;
			seen.add(key);
			return true;
		});

	if (external.length === 0) {
		return { ok: false, reason: 'no-external-episodes' };
	}

	const paired = Math.min(tmdbMain.length, external.length);
	const mapped: MappedEpisode[] = [];
	let datedPairs = 0;
	const disagreements: string[] = [];

	for (let i = 0; i < paired; i++) {
		const tmdbEp = tmdbMain[i];
		const extEp = external[i];
		if (tmdbEp.airDate && extEp.airDate) {
			datedPairs++;
			const delta = daysBetween(tmdbEp.airDate, extEp.airDate);
			if (delta !== null && delta > AIR_DATE_TOLERANCE_DAYS) {
				disagreements.push(
					`S${tmdbEp.seasonNumber}E${tmdbEp.episodeNumber} ${tmdbEp.airDate} vs S${extEp.seasonNumber}E${extEp.episodeNumber} ${extEp.airDate}`
				);
			}
		}
		mapped.push({
			tmdb: tmdbEp,
			seasonNumber: extEp.seasonNumber,
			episodeNumber: extEp.episodeNumber
		});
	}

	const allowedDisagreements = Math.max(1, Math.floor(datedPairs * AIR_DATE_DISAGREEMENT_RATIO));
	if (disagreements.length > allowedDisagreements) {
		const bySegments = pairSegmentsByAirDate(tmdbMain, external, today);
		if (bySegments) return { ok: true, mapped: bySegments };
		return {
			ok: false,
			reason: 'air-dates-disagree',
			detail: { disagreements: disagreements.slice(0, 5), datedPairs }
		};
	}

	const tmdbExtras = tmdbMain.slice(paired);
	const airedExtras = tmdbExtras.filter((ep) => ep.airDate !== null && ep.airDate <= today);
	if (airedExtras.length > 0) {
		const bySegments = pairSegmentsByAirDate(tmdbMain, external, today);
		if (bySegments) return { ok: true, mapped: bySegments };
		return {
			ok: false,
			reason: 'unmatched-aired-episodes',
			detail: {
				tmdbEpisodes: tmdbMain.length,
				externalEpisodes: external.length,
				firstUnmatched: `S${airedExtras[0].seasonNumber}E${airedExtras[0].episodeNumber}`
			}
		};
	}

	if (tmdbExtras.length > 0) {
		const lastSeason = external[external.length - 1].seasonNumber;
		let nextEpisode =
			Math.max(
				...external.filter((ep) => ep.seasonNumber === lastSeason).map((ep) => ep.episodeNumber)
			) + 1;
		for (const tmdbEp of tmdbExtras) {
			mapped.push({ tmdb: tmdbEp, seasonNumber: lastSeason, episodeNumber: nextEpisode++ });
		}
	}

	return { ok: true, mapped };
}

export interface ExternalOrderingPlan {
	seasons: (typeof seasons.$inferInsert)[];
	episodes: (typeof episodes.$inferInsert)[];
	/** TMDB's own season and episode number of each plan episode, by TMDB episode id. */
	tmdbNumbering?: TmdbEpisodeNumbering;
}

/**
 * Seasons and episodes for a mapped ordering. Season art follows the TMDB
 * season the external season starts in; specials keep TMDB's numbering and
 * start unmonitored, as in episode-group plans.
 */
export function buildExternalOrderingPlan(
	seriesId: string,
	mapped: MappedEpisode[],
	specials: TmdbEpisodeRef[],
	tmdbSeasonPosters: Map<number, string | null>
): ExternalOrderingPlan {
	const plan: ExternalOrderingPlan = { seasons: [], episodes: [] };
	const bySeason = new Map<number, MappedEpisode[]>();
	for (const entry of mapped) {
		const list = bySeason.get(entry.seasonNumber) ?? [];
		list.push(entry);
		bySeason.set(entry.seasonNumber, list);
	}

	for (const seasonNumber of [...bySeason.keys()].sort((a, b) => a - b)) {
		const entries = (bySeason.get(seasonNumber) ?? []).sort(
			(a, b) => a.episodeNumber - b.episodeNumber
		);
		const airDates = entries
			.map((entry) => entry.tmdb.airDate)
			.filter((date): date is string => Boolean(date))
			.sort();
		plan.seasons.push({
			seriesId,
			seasonNumber,
			name: `Season ${seasonNumber}`,
			overview: null,
			posterPath: tmdbSeasonPosters.get(entries[0].tmdb.seasonNumber) ?? null,
			airDate: airDates[0] ?? null,
			monitored: true,
			episodeCount: entries.length,
			episodeFileCount: 0
		});
		for (const entry of entries) {
			plan.episodes.push({
				seriesId,
				tmdbId: entry.tmdb.id,
				seasonNumber,
				episodeNumber: entry.episodeNumber,
				title: entry.tmdb.name ?? '',
				overview: entry.tmdb.overview,
				airDate: entry.tmdb.airDate,
				runtime: entry.tmdb.runtime,
				monitored: true,
				hasFile: false
			});
		}
	}

	if (specials.length > 0) {
		plan.seasons.push({
			seriesId,
			seasonNumber: 0,
			name: 'Specials',
			overview: null,
			posterPath: tmdbSeasonPosters.get(0) ?? null,
			airDate: null,
			monitored: false,
			episodeCount: specials.length,
			episodeFileCount: 0
		});
		for (const ep of specials) {
			plan.episodes.push({
				seriesId,
				tmdbId: ep.id,
				seasonNumber: 0,
				episodeNumber: ep.episodeNumber,
				title: ep.name ?? '',
				overview: ep.overview,
				airDate: ep.airDate,
				runtime: ep.runtime,
				monitored: false,
				hasFile: false
			});
		}
	}

	return plan;
}

export type ExternalOrderingFailure =
	/**
	 * The source could not be asked: network, refused key, quota, or its key
	 * is not configured (any more). Nothing can be concluded about the show.
	 */
	| 'fetch-failed'
	/** The series has no id for this source, or the source has no such show. */
	| 'external-not-found'
	/** Both sources answered but their episodes do not line up. */
	| 'ordering-mismatch';

export type ExternalOrderingPlanResult =
	| {
			ok: true;
			plan: ExternalOrderingPlan;
			/** A TVmaze id found by lookup, for the caller to keep on the series. */
			tvmazeId?: number;
	  }
	| { ok: false; reason: ExternalOrderingFailure; tvmazeId?: number };

type SourceRef =
	| { source: 'tvmaze'; showId: number; lookedUp: boolean }
	| { source: 'tvdb'; seriesId: number }
	| { source: 'imdb'; imdbId: string };

type SourceRefResult =
	{ ok: true; ref: SourceRef } | { ok: false; reason: ExternalOrderingFailure };

/** Find the provider-side show. Throws only through the TVmaze lookup (unreachable). */
async function resolveSourceRef(
	source: ExternalOrderingSource,
	ids: SeriesExternalIds
): Promise<SourceRefResult> {
	switch (source) {
		case 'tvmaze': {
			if (ids.tvmazeId) return { ok: true, ref: { source, showId: ids.tvmazeId, lookedUp: false } };
			if (!ids.tvdbId && !ids.imdbId) return { ok: false, reason: 'external-not-found' };
			const showId = await lookupTvmazeShowId({ tvdbId: ids.tvdbId, imdbId: ids.imdbId });
			return showId
				? { ok: true, ref: { source, showId, lookedUp: true } }
				: { ok: false, reason: 'external-not-found' };
		}
		case 'tvdb':
			if (!ids.tvdbId) return { ok: false, reason: 'external-not-found' };
			// A removed key is an admin action, not a verdict on the show: keep
			// the numbering until it comes back.
			if (!(await tvdbClient.isConfigured())) return { ok: false, reason: 'fetch-failed' };
			return { ok: true, ref: { source, seriesId: ids.tvdbId } };
		case 'imdb':
			if (!ids.imdbId) return { ok: false, reason: 'external-not-found' };
			if (!(await isOmdbConfigured())) return { ok: false, reason: 'fetch-failed' };
			return { ok: true, ref: { source, imdbId: ids.imdbId } };
	}
}

async function fetchProviderEpisodes(ref: SourceRef): Promise<ProviderEpisode[] | null> {
	switch (ref.source) {
		case 'tvmaze':
			return getTvmazeEpisodes(ref.showId);
		case 'tvdb':
			return tvdbClient.getSeriesEpisodes(ref.seriesId);
		case 'imdb':
			return getOmdbEpisodes(ref.imdbId);
	}
}

function toTmdbEpisodeRefs(season: Season): TmdbEpisodeRef[] {
	return (season.episodes ?? []).map((ep) => ({
		id: ep.id,
		seasonNumber: ep.season_number,
		episodeNumber: ep.episode_number,
		name: ep.name ?? null,
		overview: ep.overview ?? null,
		airDate: ep.air_date || null,
		runtime: ep.runtime ?? null
	}));
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/**
 * Build a validated plan for an external ordering. Network only - nothing is
 * written. Every TMDB season must be fetched: a mapping walks the whole
 * series in order, so one missing season would shift every episode after it.
 */
export async function resolveExternalOrderingPlan(options: {
	seriesId: string;
	tmdbId: number;
	source: ExternalOrderingSource;
	ids: SeriesExternalIds;
	language?: string | null;
	today?: string;
}): Promise<ExternalOrderingPlanResult> {
	const { source } = options;

	let refResult: SourceRefResult;
	try {
		refResult = await resolveSourceRef(source, options.ids);
	} catch (error) {
		logger.warn(
			{ source, err: errorMessage(error) },
			'[ExternalOrdering] Could not look the series up'
		);
		return { ok: false, reason: 'fetch-failed' };
	}
	if (!refResult.ok) return { ok: false, reason: refResult.reason };
	const ref = refResult.ref;
	const tvmazeId = ref.source === 'tvmaze' && ref.lookedUp ? ref.showId : undefined;

	let providerEpisodes: ProviderEpisode[] | null;
	try {
		providerEpisodes = await fetchProviderEpisodes(ref);
	} catch (error) {
		logger.warn(
			{ seriesId: options.seriesId, source, err: errorMessage(error) },
			'[ExternalOrdering] Source could not be reached'
		);
		return { ok: false, reason: 'fetch-failed', tvmazeId };
	}
	if (providerEpisodes === null) {
		return { ok: false, reason: 'external-not-found' };
	}

	const tmdbEpisodes: TmdbEpisodeRef[] = [];
	const seasonPosters = new Map<number, string | null>();
	try {
		const show = await tmdb.getTVShow(options.tmdbId, options.language);
		for (const summary of show.seasons ?? []) {
			seasonPosters.set(summary.season_number, summary.poster_path ?? null);
			const season = await tmdb.getSeason(options.tmdbId, summary.season_number, options.language);
			tmdbEpisodes.push(...toTmdbEpisodeRefs(season));
		}
	} catch (error) {
		logger.warn(
			{ tmdbId: options.tmdbId, err: errorMessage(error) },
			'[ExternalOrdering] TMDB episodes could not be fetched'
		);
		return { ok: false, reason: 'fetch-failed', tvmazeId };
	}

	const today = options.today ?? new Date().toISOString().slice(0, 10);
	const mapping = mapExternalOrdering(tmdbEpisodes, providerEpisodes, today);
	if (!mapping.ok) {
		logger.warn(
			{ seriesId: options.seriesId, source, reason: mapping.reason, ...mapping.detail },
			'[ExternalOrdering] Source numbering does not line up with TMDB episodes'
		);
		return { ok: false, reason: 'ordering-mismatch', tvmazeId };
	}

	const specials = tmdbEpisodes.filter((ep) => ep.seasonNumber === 0);
	return {
		ok: true,
		plan: {
			...buildExternalOrderingPlan(options.seriesId, mapping.mapped, specials, seasonPosters),
			tmdbNumbering: new Map(
				tmdbEpisodes.map((ep) => [
					ep.id,
					{ seasonNumber: ep.seasonNumber, episodeNumber: ep.episodeNumber }
				])
			)
		},
		tvmazeId
	};
}

export type ExternalOrderingUnavailableReason = 'not-configured' | 'no-match' | 'unreachable';

export interface ExternalOrderingOption {
	source: ExternalOrderingSource;
	name: string;
	available: boolean;
	unavailableReason?: ExternalOrderingUnavailableReason;
}

/**
 * Every external ordering, with whether it can serve this series - for the
 * edit modal, which lists them all and explains the ones it cannot offer.
 * Availability is a cheap check (ids, keys, a TVmaze lookup); whether the
 * numbering lines up is only known when the plan is built. Never throws.
 */
export async function listExternalOrderings(
	ids: SeriesExternalIds
): Promise<{ options: ExternalOrderingOption[]; tvmazeId?: number }> {
	let tvmazeId: number | undefined;
	const options = await Promise.all(
		EXTERNAL_ORDERING_SOURCES.map(async (source): Promise<ExternalOrderingOption> => {
			const base = { source, name: externalOrderingLabel(source) };
			try {
				const result = await resolveSourceRef(source, ids);
				if (result.ok) {
					if (result.ref.source === 'tvmaze' && result.ref.lookedUp) {
						tvmazeId = result.ref.showId;
					}
					return { ...base, available: true };
				}
				return {
					...base,
					available: false,
					unavailableReason: result.reason === 'fetch-failed' ? 'not-configured' : 'no-match'
				};
			} catch (error) {
				logger.debug(
					{ source, err: errorMessage(error) },
					'[ExternalOrdering] Availability check failed'
				);
				return { ...base, available: false, unavailableReason: 'unreachable' };
			}
		})
	);
	return { options, tvmazeId };
}
