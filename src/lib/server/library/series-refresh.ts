/**
 * The full rebuild behind the "Refresh" action on the series page: series
 * metadata from TMDB, then the seasons and episodes in the stored ordering,
 * keeping the monitored choices.
 */

import { db } from '#lib/server/db/index.js';
import { series, seasons, episodes, episodeFiles } from '#lib/server/db/schema.js';
import { refreshEpisodeCounts } from '#lib/server/library/episode-counts.js';
import { eq } from 'drizzle-orm';
import { tmdb } from '#lib/server/tmdb.js';
import {
	enrichAnimeMetadata,
	persistEnrichmentTitleVariants
} from '#lib/server/metadata/provider-resolution.js';
import {
	buildDefaultOrderingPlan,
	persistEpisodePlan,
	resolveEpisodeOrderingPlan,
	type SeriesEpisodePlan
} from '#lib/server/metadata/series-episode-plan.js';
import { getLibraryScheduler } from '#lib/server/library/library-scheduler.js';
import { isLikelyAnimeMedia } from '#lib/shared/anime-classification.js';
import { resolveLanguage } from '#lib/server/metadata/metadata-refresh.js';
import { libraryMediaEvents } from '#lib/server/library/LibraryMediaEvents.js';
import { createChildLogger } from '#lib/logging/index.js';
import {
	orderingFromColumns,
	orderingToColumns,
	TMDB_ORDERING
} from '#lib/server/metadata/ordering/types.js';

const logger = createChildLogger({ module: 'LibrarySeriesRefresh', logDomain: 'scans' });

export interface SeriesRefreshResult {
	episodeCount: number;
	episodeFileCount: number;
	/** Non-fatal conditions the user should know about. */
	warning?: string;
}

export interface SeriesRefreshOptions {
	/** Checked before the rebuild; true stops there. */
	isAborted?: () => boolean;
	/**
	 * For a refresh nobody asked to see: new rows become wanted only as the
	 * existing choices say. A new episode follows a season that is effectively
	 * monitored, a new season the series' setting for new items.
	 */
	newRowsFollowChoices?: boolean;
}

/** Returns null when aborted before the rebuild. */
export async function refreshSeries(
	seriesData: typeof series.$inferSelect,
	options: SeriesRefreshOptions = {}
): Promise<SeriesRefreshResult | null> {
	const id = seriesData.id;

	// Honor the per-series metadata language so a manual full rebuild
	// produces the same localized titles/overviews the background
	// metadata refresh writes. Null keeps the global TMDB default.
	// The persisted original_language avoids a TMDB probe; when it is
	// unknown the probe result is written back (lazy backfill).
	const fetchLanguage = await resolveLanguage(
		seriesData.metadataLanguageMode,
		seriesData.metadataLanguageValue,
		`/tv/${seriesData.tmdbId}`,
		{
			originalLanguage: seriesData.originalLanguage,
			onProbed: async (probed) => {
				await db.update(series).set({ originalLanguage: probed }).where(eq(series.id, id));
				logger.info(
					{ seriesId: id, originalLanguage: probed },
					'[RefreshSeries] Backfilled series original_language'
				);
			}
		}
	);

	// Fetch fresh data from TMDB (canonical identity/overview/genres)
	const [tmdbSeries, externalIds] = await Promise.all([
		tmdb.getTVShow(seriesData.tmdbId, fetchLanguage),
		tmdb.getTvExternalIds(seriesData.tmdbId).catch(() => null)
	]);

	// Determine anime classification from TMDB metadata
	const animeSignal = isLikelyAnimeMedia({
		genres: tmdbSeries.genres,
		originalLanguage: tmdbSeries.original_language,
		originCountries: tmdbSeries.origin_country,
		productionCountries: tmdbSeries.production_countries,
		title: tmdbSeries.name,
		originalTitle: tmdbSeries.original_name
	});
	const isAnime = seriesData.seriesType === 'anime' || animeSignal;

	// Fetch supplementary anime enrichment (alt titles, adult flag) from AniList + Jikan.
	// Runs in parallel; failures are silently skipped.
	const providerRefs = (seriesData.providerRefs ?? {}) as Record<string, string>;
	let adultFromEnrichment = false;
	const adultSources: string[] = [];
	if (isAnime) {
		const enrichment = await enrichAnimeMetadata(
			{
				tmdbTitle: tmdbSeries.name,
				aliases: [tmdbSeries.original_name ?? '', seriesData.title, seriesData.originalTitle ?? ''],
				year: tmdbSeries.first_air_date
					? parseInt(tmdbSeries.first_air_date.split('-')[0], 10)
					: seriesData.year
			},
			'anime'
		);
		Object.assign(providerRefs, enrichment.refs);
		for (const [pid, details] of Object.entries(enrichment.details)) {
			if (details.isAdult) {
				adultFromEnrichment = true;
				adultSources.push(pid);
			}
		}
		// Persist AniList/MAL title variants as alternate titles
		// (idempotent; language only when the provider supplies one).
		await persistEnrichmentTitleVariants('series', id, enrichment.details);
	}
	// Sticky-OR: once adult, always adult
	const newAdult = (seriesData.adult ?? false) || adultFromEnrichment;
	const newAdultSource =
		adultSources.length > 0 ? adultSources.join(',') : (seriesData.adultSource ?? null);
	const newAdultConfidence = adultFromEnrichment
		? 'provider'
		: (seriesData.adultConfidence ?? null);

	// Update series metadata - TMDB is canonical for identity/overview/genres
	await db
		.update(series)
		.set({
			posterPath: tmdbSeries.poster_path,
			backdropPath: tmdbSeries.backdrop_path,
			status: tmdbSeries.status,
			network: tmdbSeries.networks?.[0]?.name,
			providerRefs,
			title: tmdbSeries.name,
			originalTitle: tmdbSeries.original_name,
			originalLanguage: tmdbSeries.original_language,
			overview: tmdbSeries.overview,
			year: tmdbSeries.first_air_date
				? parseInt(tmdbSeries.first_air_date.split('-')[0], 10)
				: seriesData.year,
			genres: tmdbSeries.genres?.map((g) => g.name),
			tvdbId: externalIds?.tvdb_id || seriesData.tvdbId,
			imdbId: externalIds?.imdb_id || seriesData.imdbId,
			adult: newAdult,
			adultSource: newAdultSource,
			adultConfidence: newAdultConfidence
		})
		.where(eq(series.id, id));

	// Resolve the ordering plan before anything destructive. The scheme
	// is stable across refreshes: a stored group that cannot be fetched
	// leaves the current rows untouched, and an unusable one falls back
	// to default TMDB ordering instead of wiping into a broken series.
	const storedOrdering = orderingFromColumns(seriesData.episodeOrdering, seriesData.episodeGroupId);
	const resolution = await resolveEpisodeOrderingPlan({
		seriesId: id,
		tmdbId: seriesData.tmdbId,
		stored: storedOrdering,
		selection: 'stored-only',
		externalIds: {
			tvdbId: externalIds?.tvdb_id || seriesData.tvdbId,
			imdbId: externalIds?.imdb_id || seriesData.imdbId,
			tvmazeId: seriesData.tvmazeId
		},
		language: fetchLanguage
	});
	if (resolution.tvmazeId && resolution.tvmazeId !== seriesData.tvmazeId) {
		await db.update(series).set({ tvmazeId: resolution.tvmazeId }).where(eq(series.id, id));
	}

	if (resolution.kind === 'ordering-unavailable') {
		const [current] = await db
			.select({
				episodeCount: series.episodeCount,
				episodeFileCount: series.episodeFileCount
			})
			.from(series)
			.where(eq(series.id, id));
		return {
			episodeCount: current?.episodeCount ?? 0,
			episodeFileCount: current?.episodeFileCount ?? 0,
			warning:
				'Metadata was refreshed, but episode data was left unchanged: the chosen episode ordering could not be fetched, or does not line up with TMDB yet. Try again later to keep the current numbering.'
		};
	}

	// Capture (fileId -> episode numbers) before wiping episodes so we can
	// restore episodeFiles links after the rebuild assigns new UUIDs.
	const existingEpFiles = await db
		.select({ id: episodeFiles.id, episodeIds: episodeFiles.episodeIds })
		.from(episodeFiles)
		.where(eq(episodeFiles.seriesId, id));

	const existingEpisodeRows = await db
		.select({
			id: episodes.id,
			seasonNumber: episodes.seasonNumber,
			episodeNumber: episodes.episodeNumber,
			monitored: episodes.monitored
		})
		.from(episodes)
		.where(eq(episodes.seriesId, id));

	const epNumByOldId = new Map(
		existingEpisodeRows.map((e) => [e.id, { s: e.seasonNumber, e: e.episodeNumber }])
	);

	// Per-episode monitored overrides within a season must also survive
	// the rebuild, same reasoning as priorSeasonMonitored below.
	const priorEpisodeMonitored = new Map(
		existingEpisodeRows.map((e) => [`${e.seasonNumber}-${e.episodeNumber}`, e.monitored])
	);
	const fileEpNumbers = new Map(
		existingEpFiles.map((f) => [
			f.id,
			(f.episodeIds ?? []).flatMap((eid) => {
				const ep = epNumByOldId.get(eid);
				return ep ? [ep] : [];
			})
		])
	);

	// Capture each season's current monitored flag before wiping, so the
	// rebuild below can preserve a user's per-season unmonitor choice
	// instead of recomputing it from scratch (which only knows "is this
	// specials" and the series-level monitorSpecials flag, and so was
	// silently re-monitoring every season on every refresh).
	const priorSeasonMonitored = new Map(
		(
			await db
				.select({ seasonNumber: seasons.seasonNumber, monitored: seasons.monitored })
				.from(seasons)
				.where(eq(seasons.seriesId, id))
		).map((s) => [s.seasonNumber, s.monitored])
	);

	const monitorSpecials = seriesData.monitorSpecials ?? false;
	const newSeasonMonitored = (seasonNumber: number) =>
		seriesData.monitorNewItems === 'all' && (seasonNumber !== 0 || monitorSpecials);
	const seasonWanted = (seasonNumber: number) =>
		Boolean(seriesData.monitored && priorSeasonMonitored.get(seasonNumber));
	const fallbackReason =
		resolution.kind === 'default-ordering' ? resolution.fallbackReason : undefined;
	const failedSeasonNumbers: number[] = [];
	let rebuildPlan: SeriesEpisodePlan;
	if (resolution.kind === 'alternate-ordering') {
		rebuildPlan = resolution.plan;
		// Preserve existing per-season/per-episode monitored choices
		// across the rebuild instead of recomputing from scratch (which
		// only knows "is this specials" and the series-level
		// monitorSpecials flag, and so silently re-monitored every season
		// the user had explicitly turned off).
		for (const sv of rebuildPlan.seasons) {
			const prior = priorSeasonMonitored.get(sv.seasonNumber ?? Number.NaN);
			if (prior !== undefined) sv.monitored = prior;
			else if (options.newRowsFollowChoices) {
				sv.monitored = newSeasonMonitored(sv.seasonNumber ?? 0);
			}
		}
		for (const ev of rebuildPlan.episodes) {
			const prior = priorEpisodeMonitored.get(`${ev.seasonNumber}-${ev.episodeNumber}`);
			if (prior !== undefined) ev.monitored = prior;
			else if (options.newRowsFollowChoices) {
				const season = ev.seasonNumber ?? 0;
				ev.monitored = priorSeasonMonitored.has(season)
					? seasonWanted(season)
					: newSeasonMonitored(season);
			}
		}
		// Respect monitorSpecials setting for season 0 seasons/episodes
		if (monitorSpecials) {
			for (const sv of rebuildPlan.seasons) {
				if (sv.seasonNumber === 0) sv.monitored = true;
			}
			for (const ev of rebuildPlan.episodes) {
				if (ev.seasonNumber === 0) ev.monitored = true;
			}
		}
	} else {
		if (fallbackReason) {
			logger.warn(
				{ seriesId: id, tmdbId: seriesData.tmdbId, reason: fallbackReason },
				'[RefreshSeries] Stored ordering unusable; rebuilding with default TMDB ordering'
			);
		}
		// An alternate -> default fallback renumbers the series; store
		// TMDB order so future refreshes stay stable under default.
		if (storedOrdering.source !== 'tmdb') {
			await db.update(series).set(orderingToColumns(TMDB_ORDERING)).where(eq(series.id, id));
		}
		const built = await buildDefaultOrderingPlan({
			seriesId: id,
			seasonsSummary: tmdbSeries.seasons ?? [],
			fetchSeason: (seasonNumber) => tmdb.getSeason(seriesData.tmdbId, seasonNumber, fetchLanguage),
			assignSeasonMonitored: (seasonNumber, isSpecials) =>
				priorSeasonMonitored.get(seasonNumber) ??
				(options.newRowsFollowChoices
					? newSeasonMonitored(seasonNumber)
					: !isSpecials || monitorSpecials),
			assignEpisodeMonitored: ({ seasonNumber, episodeNumber, seasonMonitored }) =>
				priorEpisodeMonitored.get(`${seasonNumber}-${episodeNumber}`) ??
				(options.newRowsFollowChoices && priorSeasonMonitored.has(seasonNumber)
					? seasonWanted(seasonNumber)
					: seasonMonitored),
			paceMs: 100
		});
		rebuildPlan = built.plan;
		failedSeasonNumbers.push(...built.failedSeasonNumbers);
		if (built.failedSeasonNumbers.length > 0) {
			logger.warn(
				{ seriesId: id, failedSeasonNumbers: built.failedSeasonNumbers },
				'[RefreshSeries] Some seasons had no fetchable episode list'
			);
		}
	}

	if (options.isAborted?.()) return null;

	// Rebuild atomically: the wipe commits together with the
	// replacements, so a failure anywhere leaves the previous rows
	// intact instead of a half-rebuilt series.
	persistEpisodePlan(id, rebuildPlan, {
		wipe: true,
		preserveSeasonNumbers: failedSeasonNumbers
	});

	// A group -> default fallback renumbers the series; queue a rescan
	// so files that were never linked get picked up under the new
	// numbering (links that already exist follow their episode).
	if (
		resolution.kind === 'default-ordering' &&
		storedOrdering.source !== 'tmdb' &&
		fileEpNumbers.size > 0 &&
		seriesData.rootFolderId
	) {
		getLibraryScheduler().queueFolderScan(seriesData.rootFolderId);
	}

	// File links need no repair here: persistEpisodePlan keeps each
	// episode's row (and therefore its UUID) and prunes only the links
	// to episodes the new scheme dropped.

	const { episodeCount, episodeFileCount } = await refreshEpisodeCounts(id);

	libraryMediaEvents.emitSeriesUpdated(id);

	// Surface non-fatal conditions so a degraded refresh is visible
	// instead of silently looking like a clean one.
	const warnings: string[] = [];
	if (fallbackReason) {
		warnings.push(
			'Episode data was rebuilt with default TMDB ordering because the episode group was unusable.'
		);
	}
	if (failedSeasonNumbers.length > 0) {
		warnings.push(
			`Some seasons had no fetchable episode list and may be incomplete: ${failedSeasonNumbers.join(', ')}.`
		);
	}

	return {
		episodeCount,
		episodeFileCount,
		warning: warnings.length > 0 ? warnings.join(' ') : undefined
	};
}
