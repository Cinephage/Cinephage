/**
 * Library Add Service
 *
 * Shared logic for adding movies and series to the library.
 * Handles common operations:
 * - Root folder validation
 * - Scoring profile assignment
 * - Language profile assignment
 * - Search-on-add triggering
 */

import { db } from '#lib/server/db/index.js';
import { episodes, movies, rootFolders, series } from '#lib/server/db/schema.js';
import { and, eq, ne } from 'drizzle-orm';
import { tmdb } from '#lib/server/tmdb.js';
import { qualityFilter } from '#lib/server/quality/index.js';
import { searchOnAdd } from './searchOnAdd.js';
import { SearchWorker, workerManager } from '#lib/server/workers/index.js';
import { ValidationError, NotFoundError, ExternalServiceError } from '#lib/errors/index.js';
import { createChildLogger } from '#lib/logging/index.js';
import { todayDateString } from '#lib/utils/format.js';
import { getEffectiveAnimeRootFolderEnforcement } from './anime-root-enforcement-settings.js';
import { evaluateIndexerSearchAvailability } from '#lib/server/indexers/search/availability.js';
import { resolveAllowedIndexerIds } from '#lib/server/indexers/search/profile-indexer-filter.js';
import { getIndexerManager } from '#lib/server/indexers/IndexerManager.js';
import type { KindId } from '#lib/media-kinds/types.js';

const logger = createChildLogger({ logDomain: 'scans' as const });

export type MediaType = 'movie' | 'tv' | 'music';

/** Root folders exist per kind; music folders are validated by the same rule. */
export type RootFolderKind = KindId;

export interface RootFolderInfo {
	id: string;
	path: string;
	mediaType: string;
	mediaSubType: string;
}

export interface RootFolderValidationOptions {
	requireWritable?: boolean;
	enforceAnimeSubtype?: boolean;
	isAnimeMedia?: boolean;
	mediaTitle?: string;
}

export interface ExternalIds {
	imdbId: string | null;
	tvdbId: number | null;
}

export interface SearchOnAddResult {
	triggered: boolean;
	/** Set when no indexers are configured for automatic search */
	searchWarning?: string;
}

/**
 * Validate that a root folder exists and is for the correct media type
 */
export async function validateRootFolder(
	rootFolderId: string,
	expectedMediaType: RootFolderKind,
	options: RootFolderValidationOptions = {}
): Promise<RootFolderInfo> {
	const [folder] = await db
		.select()
		.from(rootFolders)
		.where(eq(rootFolders.id, rootFolderId))
		.limit(1);

	if (!folder) {
		throw new NotFoundError('Root folder', rootFolderId);
	}

	if (folder.mediaType !== expectedMediaType) {
		const typeLabel =
			expectedMediaType === 'movie'
				? 'Movies'
				: expectedMediaType === 'music'
					? 'Music'
					: 'TV shows';
		throw new ValidationError(`Root folder is not configured for ${typeLabel}`, {
			mediaType: folder.mediaType,
			expected: expectedMediaType
		});
	}

	if (options.requireWritable && folder.readOnly) {
		throw new ValidationError('Root folder is read-only', {
			rootFolderId: folder.id,
			rootFolderName: folder.name
		});
	}

	const mediaSubType = folder.mediaSubType ?? 'standard';
	if (options.enforceAnimeSubtype && typeof options.isAnimeMedia === 'boolean') {
		const expectedMediaSubType = options.isAnimeMedia ? 'anime' : 'standard';
		if (mediaSubType !== expectedMediaSubType) {
			const mediaLabel = options.isAnimeMedia ? 'Anime' : 'Standard';
			const expectedLabel = expectedMediaSubType === 'anime' ? 'Anime' : 'Standard';
			throw new ValidationError(
				`${mediaLabel} media can only be added to a ${expectedLabel} root folder while anime enforcement is enabled`,
				{
					rootFolderId: folder.id,
					rootFolderName: folder.name,
					mediaSubType,
					expectedMediaSubType,
					isAnimeMedia: options.isAnimeMedia,
					title: options.mediaTitle
				}
			);
		}
	}

	return {
		id: folder.id,
		path: folder.path,
		mediaType: folder.mediaType,
		mediaSubType
	};
}

export async function getAnimeSubtypeEnforcement(): Promise<boolean> {
	return getEffectiveAnimeRootFolderEnforcement();
}

/**
 * Get the effective scoring profile ID (provided, owning library, or default)
 */
export async function getEffectiveScoringProfileId(
	providedProfileId?: string | null,
	owningLibrary?: { qualityProfileId: string | null } | null
): Promise<string> {
	// Ensure built-in profiles exist as valid FK targets before resolving the final profile ID.
	await qualityFilter.seedDefaultScoringProfiles();

	if (providedProfileId) {
		const profile = await qualityFilter.getProfile(providedProfileId);
		if (!profile) {
			throw new ValidationError(
				'Selected quality profile is no longer valid. Refresh and try again.',
				{ scoringProfileId: providedProfileId }
			);
		}
		return providedProfileId;
	}

	if (owningLibrary?.qualityProfileId) {
		const profile = await qualityFilter.getProfile(owningLibrary.qualityProfileId);
		if (profile) {
			return owningLibrary.qualityProfileId;
		}
	}

	const defaultProfile = await qualityFilter.getDefaultScoringProfile();
	return defaultProfile.id;
}

/**
 * Fetch external IDs for a movie from TMDB
 */
export async function fetchMovieExternalIds(tmdbId: number): Promise<ExternalIds> {
	try {
		const externalIds = await tmdb.getMovieExternalIds(tmdbId);
		return {
			imdbId: externalIds.imdb_id,
			tvdbId: null
		};
	} catch {
		logger.warn({ tmdbId }, '[LibraryAddService] Failed to fetch external IDs for movie');
		return { imdbId: null, tvdbId: null };
	}
}

/**
 * Fetch external IDs for a TV series from TMDB
 */
export async function fetchSeriesExternalIds(tmdbId: number): Promise<ExternalIds> {
	try {
		const externalIds = await tmdb.getTvExternalIds(tmdbId);
		return {
			imdbId: externalIds.imdb_id,
			tvdbId: externalIds.tvdb_id
		};
	} catch {
		logger.warn({ tmdbId }, '[LibraryAddService] Failed to fetch external IDs for series');
		return { imdbId: null, tvdbId: null };
	}
}

/**
 * Fetch movie details from TMDB with proper error handling
 */
export async function fetchMovieDetails(tmdbId: number) {
	try {
		return await tmdb.getMovie(tmdbId);
	} catch (error) {
		throw new ExternalServiceError(
			'TMDB',
			error instanceof Error ? error.message : 'Failed to fetch movie details'
		);
	}
}

/**
 * Fetch TV series details from TMDB with proper error handling
 */
export async function fetchSeriesDetails(tmdbId: number) {
	try {
		return await tmdb.getTVShow(tmdbId);
	} catch (error) {
		throw new ExternalServiceError(
			'TMDB',
			error instanceof Error ? error.message : 'Failed to fetch series details'
		);
	}
}

/**
 * Trigger search-on-add for a movie with worker fallback
 */
export async function triggerMovieSearch(params: {
	movieId: string;
	tmdbId: number;
	imdbId: string | null;
	title: string;
	year?: number;
	scoringProfileId?: string;
}): Promise<SearchOnAddResult> {
	const { movieId, tmdbId, imdbId, title, year, scoringProfileId } = params;

	const indexerManager = await getIndexerManager();
	const availability = evaluateIndexerSearchAvailability(await indexerManager.getIndexers(), {
		searchType: 'movie',
		searchSource: 'automatic',
		allowedIndexerIds: await resolveAllowedIndexerIds(scoringProfileId),
		scoringProfileId,
		getDefinitionCapabilities: (id) => indexerManager.getDefinitionCapabilities(id)
	});

	if (!availability.ok) {
		logger.info(
			{ movieId, code: availability.code },
			'[LibraryAddService] Skipping on-add search: no automatic indexers available'
		);
		return { triggered: false, searchWarning: availability.message };
	}

	// Adding a movie unmonitored with a search asks for one search now. A
	// monitored one that is switched off while the search runs is let go.
	const movieRow = await db.query.movies.findFirst({
		where: eq(movies.id, movieId),
		columns: { monitored: true }
	});
	const bypassMonitoring = !movieRow?.monitored;

	const worker = new SearchWorker({
		mediaType: 'movie',
		mediaId: movieId,
		title,
		tmdbId,
		searchFn: async () => {
			const result = await searchOnAdd.searchForMovie({
				movieId,
				tmdbId,
				imdbId,
				title,
				year,
				scoringProfileId,
				bypassMonitoring
			});
			return {
				searched: 1,
				found: result.success ? 1 : 0,
				grabbed: result.success ? 1 : 0
			};
		}
	});

	try {
		workerManager.spawnInBackground(worker);
		return { triggered: true };
	} catch (error) {
		// Concurrency limit reached - fall back to fire and forget
		logger.warn(
			{
				movieId,
				error: error instanceof Error ? error.message : 'Unknown error'
			},
			'[LibraryAddService] Could not create search worker, running directly'
		);

		searchOnAdd
			.searchForMovie({
				movieId,
				tmdbId,
				imdbId,
				title,
				year,
				scoringProfileId,
				bypassMonitoring
			})
			.catch((e: unknown) => {
				logger.warn(
					{
						movieId,
						error: e instanceof Error ? e.message : 'Unknown error'
					},
					'[LibraryAddService] Background search failed for movie'
				);
			});

		return { triggered: true };
	}
}

/**
 * Trigger search-on-add for a series with worker fallback
 */
export async function triggerSeriesSearch(params: {
	seriesId: string;
	tmdbId: number;
	title: string;
	/** Set when only part of the series was asked for; nothing else is searched. */
	episodeIds?: ReadonlySet<string>;
}): Promise<SearchOnAddResult> {
	const { seriesId, tmdbId, title, episodeIds } = params;

	const indexerManager = await getIndexerManager();
	const seriesRow = await db.query.series.findFirst({
		where: eq(series.id, seriesId),
		columns: { scoringProfileId: true }
	});
	const seriesProfileId = seriesRow?.scoringProfileId ?? undefined;
	const availability = evaluateIndexerSearchAvailability(await indexerManager.getIndexers(), {
		searchType: 'tv',
		searchSource: 'automatic',
		allowedIndexerIds: await resolveAllowedIndexerIds(seriesProfileId),
		scoringProfileId: seriesProfileId,
		getDefinitionCapabilities: (id) => indexerManager.getDefinitionCapabilities(id)
	});

	if (!availability.ok) {
		logger.info(
			{ seriesId, code: availability.code },
			'[LibraryAddService] Skipping on-add search: no automatic indexers available'
		);
		return { triggered: false, searchWarning: availability.message };
	}

	async function runSeriesSearch(): Promise<{ searched: number; found: number; grabbed: number }> {
		const result = await searchOnAdd.searchForMissingEpisodes(seriesId, undefined, { episodeIds });
		// The series-wide fallback below knows no limit, so it could grab
		// seasons outside of it. Monitoring picks up what airs later.
		if (episodeIds || result.summary.searched > 0) {
			return {
				searched: result.summary.searched,
				found: result.summary.found,
				grabbed: result.summary.grabbed
			};
		}

		// Nothing to look for in a series that has aired: what is missing is not
		// monitored, and must not be downloaded.
		const regular = await db.query.episodes.findMany({
			where: and(eq(episodes.seriesId, seriesId), ne(episodes.seasonNumber, 0)),
			columns: { airDate: true, monitored: true }
		});
		const today = todayDateString();
		const hasAired = regular.some((ep) => !!ep.airDate && ep.airDate <= today);
		if (hasAired || !regular.some((ep) => ep.monitored)) {
			return { searched: 0, found: 0, grabbed: 0 };
		}

		// A new series where all episodes are future-dated. Fall back to a broader
		// series/pack search so the user gets a result even before individual
		// episodes have aired.
		logger.info(
			{ seriesId, tmdbId, title },
			'[LibraryAddService] No aired episodes for search-on-add; falling back to series-level search'
		);
		const seriesData = await db.query.series.findFirst({ where: eq(series.id, seriesId) });
		if (!seriesData) {
			return { searched: 0, found: 0, grabbed: 0 };
		}
		const broadResult = await searchOnAdd.searchForSeries({
			seriesId,
			tmdbId: seriesData.tmdbId,
			tvdbId: seriesData.tvdbId,
			imdbId: seriesData.imdbId,
			title: seriesData.title,
			year: seriesData.year ?? undefined,
			scoringProfileId: seriesData.scoringProfileId ?? undefined
		});
		return {
			searched: 1,
			found: broadResult.success ? 1 : 0,
			grabbed: broadResult.success ? 1 : 0
		};
	}

	const worker = new SearchWorker({
		mediaType: 'series',
		mediaId: seriesId,
		title,
		tmdbId,
		searchFn: runSeriesSearch
	});

	try {
		workerManager.spawnInBackground(worker);
		return { triggered: true };
	} catch (error) {
		// Concurrency limit reached - fall back to fire and forget
		logger.warn(
			{
				seriesId,
				error: error instanceof Error ? error.message : 'Unknown error'
			},
			'[LibraryAddService] Could not create search worker, running directly'
		);

		runSeriesSearch().catch((err) => {
			logger.warn(
				{
					seriesId,
					error: err instanceof Error ? err.message : 'Unknown error'
				},
				'[LibraryAddService] Background search failed for series'
			);
		});

		return { triggered: true };
	}
}
