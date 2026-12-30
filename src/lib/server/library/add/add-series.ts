import { randomUUID } from 'node:crypto';

import { db } from '#lib/server/db/index.js';
import { series } from '#lib/server/db/schema.js';
import { eq } from 'drizzle-orm';
import { tmdb } from '#lib/server/tmdb.js';
import { getLanguageProfileService } from '#lib/server/subtitles/services/LanguageProfileService.js';
import {
	fetchSeriesDetails,
	fetchSeriesExternalIds,
	validateRootFolder,
	getAnimeSubtypeEnforcement,
	getEffectiveScoringProfileId,
	triggerSeriesSearch
} from '#lib/server/library/LibraryAddService.js';
import { isLikelyAnimeMedia } from '#lib/shared/anime-classification.js';
import { fetchAndStoreSeriesAlternateTitles } from '#lib/server/services/AlternateTitleService.js';
import {
	buildDefaultOrderingPlan,
	persistEpisodePlanIn,
	resolveEpisodeOrderingPlan,
	type DefaultOrderingPlanOptions,
	type SeriesEpisodePlan
} from '#lib/server/metadata/series-episode-plan.js';
import type { FileEpisode, ListedEpisode } from '#lib/server/metadata/file-numbering.js';
import { formatEpisodePointerToken } from '#lib/server/downloads/episode-pointer.js';
import { orderingToColumns, TMDB_ORDERING } from '#lib/server/metadata/ordering/types.js';
import { ValidationError } from '#lib/errors/index.js';
import { NamingService, type MediaNamingInfo } from '#lib/server/library/naming/NamingService.js';
import { namingSettingsService } from '#lib/server/library/naming/NamingSettingsService.js';
import { resolveLocalizedTitlesForFormats } from '#lib/server/library/naming/localization.js';
import { getLibraryEntityService } from '#lib/server/library/LibraryEntityService.js';
import { libraryMediaEvents } from '#lib/server/library/LibraryMediaEvents.js';
import type { AddSeriesRequest } from '#lib/validation/schemas.js';
import { createChildLogger } from '#lib/logging/index.js';

const logger = createChildLogger({ module: 'SeriesAdd', logDomain: 'scans' });

export type AddSeriesInput = AddSeriesRequest;

export type AddSeriesResult =
	| {
			outcome: 'added';
			seriesId: string;
			tmdbId: number;
			title: string;
			year: number | null;
			path: string;
			monitored: boolean;
			episodeCount: number;
			searchTriggered: boolean;
			searchWarning?: string;
	  }
	| { outcome: 'exists'; seriesId: string };

/** Episode-scope key for membership checks against stored episode numbering. */
function episodeKey(seasonNumber: number, episodeNumber: number): string {
	return `${seasonNumber}x${episodeNumber}`;
}

async function generateSeriesFolderName(
	title: string,
	year?: number,
	tvdbId?: number,
	tmdbId?: number,
	imdbId?: string,
	originalTitle?: string
): Promise<string> {
	const config = namingSettingsService.getConfigSync();
	const namingService = new NamingService(config);
	// Parity with rename preview: localized-title tokens resolve at add time.
	const localizedTitles = tmdbId ? await resolveLocalizedTitlesForFormats('series', tmdbId) : {};
	const info: MediaNamingInfo = {
		title,
		originalTitle,
		year,
		tvdbId,
		tmdbId,
		imdbId,
		localizedTitles
	};
	return namingService.generateSeriesFolderName(info);
}

/**
 * Shared series-add orchestration behind both POST /api/library/series and
 * request approval - the single implementation, not duplicated anywhere.
 *
 * Episode-selection semantics: when `monitoredEpisodes` is provided it wins -
 * exactly the listed episodes are monitored, and a season is monitored iff
 * it contains at least one listed episode. Otherwise `monitoredSeasons` says
 * which seasons are monitored, none for an empty list, and `monitorType` which
 * of their episodes; without the list, `monitorType` and `monitorSpecials` say
 * both.
 *
 * `folder` is the folder the show already has, below its root folder. Without
 * one, the naming settings give it a name.
 *
 * `selectionNumbering` says whose numbers `monitoredSeasons` and
 * `monitoredEpisodes` are: those of the order the show is stored in, or those
 * of TMDB, which is where a show is picked before it is in the library. The two
 * only differ when the show gets another episode order than the one of TMDB.
 *
 * `fileEpisodes` is for a caller that brings the show's episode numbers along,
 * such as an import of files another application has named: a TMDB episode group
 * is then only picked when it has the episodes under those numbers.
 */
export async function addSeriesToLibrary(
	input: AddSeriesInput,
	{
		folder,
		selectionNumbering = 'stored',
		fileEpisodes
	}: {
		folder?: string;
		selectionNumbering?: 'stored' | 'tmdb';
		fileEpisodes?: FileEpisode[];
	} = {}
): Promise<AddSeriesResult> {
	const {
		tmdbId,
		rootFolderId,
		scoringProfileId,
		monitored,
		seasonFolder,
		seriesType,
		monitorType,
		monitorNewItems,
		monitorSpecials,
		monitoredSeasons: providedSelectedSeasons,
		monitoredEpisodes,
		searchOnAdd: shouldSearch,
		wantsSubtitles,
		languageProfileId,
		subtitleRequirementsOverride
	} = input;

	if (languageProfileId) {
		const languageProfile = await getLanguageProfileService().getProfile(languageProfileId);
		if (!languageProfile) {
			throw new ValidationError(`Language profile not found: ${languageProfileId}`);
		}
	}

	const existingSeries = await db
		.select({ id: series.id })
		.from(series)
		.where(eq(series.tmdbId, tmdbId))
		.limit(1);

	if (existingSeries.length > 0) {
		return { outcome: 'exists', seriesId: existingSeries[0].id };
	}

	const tvDetails = await fetchSeriesDetails(tmdbId);
	const enforceAnimeSubtype = await getAnimeSubtypeEnforcement();
	const isAnimeMedia = isLikelyAnimeMedia({
		genres: tvDetails.genres,
		originalLanguage: tvDetails.original_language,
		originCountries: tvDetails.origin_country,
		productionCountries: tvDetails.production_countries,
		title: tvDetails.name,
		originalTitle: tvDetails.original_name
	});

	await validateRootFolder(rootFolderId, 'tv', {
		requireWritable: true,
		enforceAnimeSubtype,
		isAnimeMedia,
		mediaTitle: tvDetails.name
	});
	const owningLibrary = await getLibraryEntityService().resolveOwningLibraryForRootFolder(
		rootFolderId,
		'tv'
	);

	const { imdbId, tvdbId } = await fetchSeriesExternalIds(tmdbId);

	const year = tvDetails.first_air_date
		? new Date(tvDetails.first_air_date).getFullYear()
		: undefined;
	const folderName = await generateSeriesFolderName(
		tvDetails.name,
		year,
		tvdbId ?? undefined,
		tmdbId,
		imdbId ?? undefined,
		tvDetails.original_name ?? undefined
	);

	const totalEpisodes =
		tvDetails.seasons
			?.filter((s) => s.season_number !== 0 || monitorSpecials)
			.reduce((sum, s) => sum + (s.episode_count ?? 0), 0) ?? 0;

	// What TMDB's own listing holds outside the specials: an episode group
	// picked for the show has to hold as much.
	const regularEpisodes =
		tvDetails.seasons
			?.filter((s) => s.season_number !== 0)
			.reduce((sum, s) => sum + (s.episode_count ?? 0), 0) ?? 0;

	/** TMDB's own listing; null when a season of it cannot be read. */
	const loadListing = async (): Promise<ListedEpisode[] | null> => {
		const listing: ListedEpisode[] = [];
		for (const { season_number, episode_count } of tvDetails.seasons ?? []) {
			if (!episode_count) continue;
			const season = await tmdb.getSeason(tmdbId, season_number).catch(() => null);
			if (!season?.episodes?.length) return null;
			for (const episode of season.episodes) {
				listing.push({
					seasonNumber: episode.season_number,
					episodeNumber: episode.episode_number,
					airDate: episode.air_date,
					tmdbId: episode.id
				});
			}
		}
		return listing;
	};

	const effectiveProfileId = await getEffectiveScoringProfileId(scoringProfileId, owningLibrary);

	// Pre-generate the series ID so the plan and the series row can commit
	// atomically below; the chosen ordering scheme is resolved up front.
	const seriesId = randomUUID();
	const resolution = await resolveEpisodeOrderingPlan({
		seriesId,
		tmdbId,
		stored: TMDB_ORDERING,
		selection: 'auto',
		preferredOrdering: owningLibrary.defaultEpisodeOrdering,
		files: fileEpisodes && { episodes: fileEpisodes, loadListing },
		defaultEpisodeCount: regularEpisodes,
		externalIds: { tvdbId, imdbId }
	});
	if (fileEpisodes && resolution.kind === 'default-ordering' && resolution.fallbackReason) {
		logger.warn(
			{ seriesId, tmdbId, reason: resolution.fallbackReason },
			'[SeriesAdd] TMDB numbers this show differently from its files; files can be linked to other episodes'
		);
	}
	if (resolution.kind === 'alternate-ordering' && resolution.movedFiles?.length) {
		const files = resolution.movedFiles.map(({ seasonNumber, episodeNumber }) =>
			formatEpisodePointerToken(seasonNumber, episodeNumber)
		);
		logger.warn(
			{ seriesId, tmdbId, ordering: resolution.ordering, files },
			'[SeriesAdd] TMDB numbers this show differently from its files; an episode group was taken by the air dates, so check that these files have the right episodes'
		);
	}
	const orderingColumns = orderingToColumns(
		resolution.kind === 'alternate-ordering' ? resolution.ordering : TMDB_ORDERING
	);

	// Explicit episode selection narrows monitored seasons to the seasons
	// containing listed episodes (plus any explicitly provided seasons).
	const selectedEpisodes = monitoredEpisodes?.length
		? new Set(monitoredEpisodes.map((e) => episodeKey(e.seasonNumber, e.episodeNumber)))
		: null;
	const selectedSeasons = selectedEpisodes
		? [
				...new Set([
					...(providedSelectedSeasons ?? []),
					...(monitoredEpisodes?.map((e) => e.seasonNumber) ?? [])
				])
			]
		: providedSelectedSeasons;

	const recentCutoffDate = new Date();
	recentCutoffDate.setDate(recentCutoffDate.getDate() - 90);
	const today = new Date();
	const seasonNumbers =
		resolution.kind === 'alternate-ordering'
			? resolution.plan.seasons.map((season) => season.seasonNumber)
			: (tvDetails.seasons ?? []).map((season) => season.season_number);
	const maxSeasonNumber = Math.max(...seasonNumbers.filter((number) => number > 0));

	const assignSeasonMonitored = (seasonNumber: number, isSpecials: boolean): boolean => {
		if (selectedSeasons) {
			return selectedSeasons.includes(seasonNumber);
		}
		if (isSpecials && !monitorSpecials) return false;
		switch (monitorType) {
			case 'all':
			case 'recent':
				return seasonNumber > 0 || monitorSpecials;
			case 'firstSeason':
				return seasonNumber === 1;
			case 'lastSeason':
				return seasonNumber === maxSeasonNumber;
			case 'none':
				return false;
			default:
				return seasonNumber > 0 || monitorSpecials;
		}
	};
	const assignEpisodeMonitored: DefaultOrderingPlanOptions['assignEpisodeMonitored'] = ({
		seasonNumber,
		episodeNumber,
		airDate,
		seasonMonitored
	}) => {
		if (selectedEpisodes) {
			return selectedEpisodes.has(episodeKey(seasonNumber, episodeNumber));
		}
		if (seasonMonitored) {
			const airDateValue = airDate ? new Date(airDate) : null;
			const hasAired = airDateValue ? airDateValue <= today : false;
			const isRecent = airDateValue ? airDateValue >= recentCutoffDate : false;
			switch (monitorType) {
				case 'pilot':
					return seasonNumber === 1 && episodeNumber === 1;
				case 'future':
					return !hasAired;
				case 'recent':
					return !hasAired || isRecent;
				default:
					return seasonMonitored;
			}
		}
		return seasonMonitored;
	};

	let plan: SeriesEpisodePlan = { seasons: [], episodes: [] };
	let failedSeasonNumbers: number[] = [];
	let searchWarning: string | undefined;
	if (resolution.kind === 'default-ordering') {
		// Default TMDB ordering (or a rejected group fell back to it).
		const built = await buildDefaultOrderingPlan({
			seriesId,
			seasonsSummary: tvDetails.seasons ?? [],
			fetchSeason: (seasonNumber) => tmdb.getSeason(tmdbId, seasonNumber),
			assignSeasonMonitored,
			assignEpisodeMonitored,
			paceMs: 50
		});
		plan = built.plan;
		failedSeasonNumbers = built.failedSeasonNumbers;
	} else if (
		resolution.kind === 'alternate-ordering' &&
		selectionNumbering === 'tmdb' &&
		selectedSeasons?.length
	) {
		// An episode is picked by where TMDB lists it, wherever this order has it. A
		// season is monitored when it holds a picked episode.
		const { tmdbNumbering } = resolution.plan;
		const planEpisodes = resolution.plan.episodes.map((episode) => {
			const { seasonNumber, episodeNumber } = tmdbNumbering?.get(episode.tmdbId ?? 0) ?? episode;
			return {
				...episode,
				monitored: assignEpisodeMonitored({
					seasonNumber,
					episodeNumber,
					airDate: episode.airDate ?? null,
					seasonMonitored: assignSeasonMonitored(seasonNumber, seasonNumber === 0)
				})
			};
		});
		const picked = planEpisodes.filter((episode) => episode.monitored);
		plan = {
			seasons: resolution.plan.seasons.map((season) => ({
				...season,
				monitored: picked.some((episode) => episode.seasonNumber === season.seasonNumber)
			})),
			episodes: planEpisodes
		};
		// The search on add would find nothing to look for: it goes by what is
		// monitored, and it leaves out specials.
		if (picked.length === 0) {
			searchWarning =
				'None of the selected episodes are in the episode order of this series, so nothing is monitored';
		} else if (shouldSearch && picked.every((episode) => episode.seasonNumber === 0)) {
			searchWarning =
				'The selected episodes are specials in the episode order of this series, which are not searched for when it is added';
		}
	} else if (resolution.kind === 'alternate-ordering') {
		plan = resolution.plan;
		// Seasons and episodes are picked by number. When this order has none of those
		// numbers, everything stays monitored: better than a show nothing is looked for.
		const isPicked = selectedEpisodes
			? plan.episodes.some((episode) =>
					selectedEpisodes.has(episodeKey(episode.seasonNumber, episode.episodeNumber))
				)
			: !selectedSeasons?.length || selectedSeasons.some((n) => seasonNumbers.includes(n));
		if (isPicked) {
			const monitoredBySeason = new Map(
				seasonNumbers.map((number) => [number, assignSeasonMonitored(number, number === 0)])
			);
			plan = {
				seasons: plan.seasons.map((season) => ({
					...season,
					monitored: monitoredBySeason.get(season.seasonNumber)
				})),
				episodes: plan.episodes.map((episode) => ({
					...episode,
					monitored: assignEpisodeMonitored({
						seasonNumber: episode.seasonNumber,
						episodeNumber: episode.episodeNumber,
						airDate: episode.airDate ?? null,
						seasonMonitored: monitoredBySeason.get(episode.seasonNumber) ?? false
					})
				}))
			};
		}
	}

	// The series row and its seasons/episodes commit atomically: a failed
	// plan insert can no longer strand a series with no episodes.
	const [newSeries] = db.transaction((tx) => {
		const inserted = tx
			.insert(series)
			.values({
				id: seriesId,
				tmdbId,
				tvdbId,
				imdbId,
				title: tvDetails.name,
				originalLanguage: tvDetails.original_language,
				originalTitle: tvDetails.original_name,
				year,
				overview: tvDetails.overview,
				posterPath: tvDetails.poster_path,
				backdropPath: tvDetails.backdrop_path,
				status: tvDetails.status,
				network: tvDetails.networks?.[0]?.name ?? null,
				genres: tvDetails.genres?.map((g) => g.name) ?? [],
				path: folder ?? folderName,
				libraryId: owningLibrary.id,
				rootFolderId,
				scoringProfileId: effectiveProfileId,
				desiredResolution: input.desiredResolution ?? null,
				maxResolution: input.maxResolution ?? null,
				monitored,
				monitorNewItems,
				monitorSpecials,
				seasonFolder,
				seriesType,
				episodeCount: totalEpisodes,
				episodeFileCount: 0,
				wantsSubtitles,
				languageProfileId: languageProfileId ?? null,
				subtitleRequirementsOverride: subtitleRequirementsOverride ?? null,
				...orderingColumns,
				tvmazeId: resolution.tvmazeId ?? null
			})
			.returning()
			.all();
		persistEpisodePlanIn(tx, seriesId, plan, { wipe: false });
		return inserted;
	});

	if (failedSeasonNumbers.length > 0) {
		logger.warn(
			{ seriesId, tmdbId, failedSeasonNumbers },
			'[SeriesAdd] Some seasons had no fetchable episode list; a series refresh can fill them'
		);
	}

	fetchAndStoreSeriesAlternateTitles(newSeries.id, tmdbId).catch((err) => {
		logger.warn(
			{
				seriesId: newSeries.id,
				tmdbId,
				error: err instanceof Error ? err.message : String(err)
			},
			'Failed to fetch alternate titles for series'
		);
	});

	let searchTriggered = false;
	if (searchWarning) {
		logger.warn({ seriesId, tmdbId, selectedSeasons }, `[SeriesAdd] ${searchWarning}`);
	} else if (shouldSearch) {
		const searchResult = await triggerSeriesSearch({
			seriesId: newSeries.id,
			tmdbId,
			title: tvDetails.name
		});
		searchTriggered = searchResult.triggered;
		searchWarning = searchResult.searchWarning;
	}

	libraryMediaEvents.emitLibraryDataChanged({
		source: 'series',
		reason: 'series-added',
		entityId: newSeries.id,
		tmdbId
	});

	return {
		outcome: 'added',
		seriesId: newSeries.id,
		tmdbId,
		title: newSeries.title,
		year: newSeries.year ?? null,
		path: newSeries.path,
		monitored: newSeries.monitored ?? true,
		episodeCount: newSeries.episodeCount ?? 0,
		searchTriggered,
		searchWarning
	};
}
