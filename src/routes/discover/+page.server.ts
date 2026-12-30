import { tmdb } from '#lib/server/tmdb.js';
import { getDiscoverResults, resolveWithOriginalLanguage } from '#lib/server/discover.js';
import { catalogSourceForKind } from '#lib/server/catalog/registry.js';
import { musicLegacyRows } from '#lib/server/catalog/deezer.js';
import { musicGenreOptions, musicLanding } from '#lib/server/catalog/musicLanding.js';
import { markMusicRowsInLibrary } from '#lib/server/music/markInLibrary.js';
import { contentFilterPipeline } from '#lib/server/filters/ContentFilterPipeline.js';
import type { WatchProvider } from '#lib/types/tmdb.js';
import type { TmdbCertificationsResponse } from '#lib/server/tmdb.js';
import { createChildLogger } from '#lib/logging/index.js';

import {
	parseDiscoverParams,
	isDefaultView as checkDefaultView,
	hasActiveDiscoverFilters
} from '#lib/utils/discoverParams.js';
import { idsFrom, readSelection, stringIdsFrom } from '#lib/filters/index.js';
import { EMPTY_FACET_OPTIONS, buildFacetGroups } from '#lib/server/filters/facets.js';
import { isKindId, type KindFilter } from '#lib/media-kinds/registry.js';
import type { MusicRowItem } from '#lib/components/discover/music-row-item.js';
import { TMDB } from '#lib/config/constants.js';
import { matchesReleaseStatus, parseReleaseStatuses } from '#lib/filters/release-status.js';
import { enrichWithReleaseDates } from '#lib/server/release-enrichment.js';
import { db } from '#lib/server/db/index.js';
import { languageSettings } from '#lib/server/db/schema.js';
import { eq } from 'drizzle-orm';

import type { PageServerLoad } from './$types';
import { hiddenLibrariesFor, type HiddenLibraries } from '#lib/server/library/visibility.js';

const logger = createChildLogger({ module: 'DiscoverPage', logDomain: 'system' });

// Row id of the language_settings singleton (see LanguageSettingsService).
const LANGUAGE_SETTINGS_SINGLETON_ID = 'singleton';

/**
 * The page data is streamed: the load returns at once and the TMDB work
 * resolves into `discover`. A click on Discover then shows the header, tabs
 * and search immediately, with placeholder rows, instead of a dead link for
 * as long as TMDB takes (a cold cache is several sequential TMDB round trips
 * plus one release-date lookup per movie tile).
 */
export const load: PageServerLoad = ({ locals, url }) => ({
	discover: loadDiscover(url, hiddenLibrariesFor(locals.user))
});

async function loadDiscover(url: URL, hiddenLibraries: HiddenLibraries) {
	const params = parseDiscoverParams(url.searchParams);
	const {
		type,
		page,
		sortBy,
		trending,
		topRated,
		withWatchProviders,
		watchRegion,
		withNetworks,
		withGenres,
		withOriginalLanguage: urlOriginalLanguage,
		minDate,
		maxDate,
		minRating,
		certification,
		releaseStatus,
		excludeInLibrary
	} = params;
	const { nowPlaying } = params;

	// The tab decides which facets exist; the selection is read with the same
	// codec the client uses, so both sides agree on what is selected.
	const kind: KindFilter = isKindId(type) ? type : 'all';
	const selection = readSelection(url.searchParams, kind);

	// Resolve the content-origin filter. Order: explicit URL param →
	// language_settings.discover_original_filter (canonical base tag) → none.
	// The response locale is deliberately NOT used here - localization and
	// content-origin filtering are separate concerns (language-system spec §5).
	let storedOriginalFilter: string | null = null;
	try {
		const languageRow = await db.query.languageSettings.findFirst({
			where: eq(languageSettings.id, LANGUAGE_SETTINGS_SINGLETON_ID)
		});
		storedOriginalFilter = languageRow?.discoverOriginalFilter ?? null;
	} catch (e) {
		logger.warn({ err: e }, 'Failed to read language_settings discover filter');
	}
	const withOriginalLanguage = resolveWithOriginalLanguage(
		urlOriginalLanguage,
		storedOriginalFilter
	);
	// What the stored filter alone would apply. The panel needs it so that
	// clearing the language over it writes an explicit override, while
	// clearing it on an instance without one leaves the URL clean.
	const storedOriginDefault = resolveWithOriginalLanguage(null, storedOriginalFilter);
	const facetDefaults = { language: storedOriginDefault ?? undefined };
	// A content-origin filter (URL or the stored instance filter) can only be
	// applied by the /discover endpoints. The curated rows (trending,
	// top-rated, now-playing, default dashboard) must yield to the grid when
	// one is active, or the stored setting would silently do nothing.
	const originFilterActive = Boolean(withOriginalLanguage);

	// The panel must show the origin filter that is actually applied, including
	// the instance-level stored one, or it would claim "any language" over a
	// filtered grid.
	const effectiveSelection =
		withOriginalLanguage && !selection.language
			? { ...selection, language: { kind: 'scalar' as const, value: withOriginalLanguage } }
			: selection;

	const { withKeywords } = params;
	const { withoutKeywords } = params;

	const isDefaultViewCheck = checkDefaultView(url.searchParams, params);

	// Check if TMDB is configured before making any API calls
	const tmdbConfigured = await tmdb.isConfigured();
	if (!tmdbConfigured) {
		return {
			viewType: 'not_configured' as const,
			tmdbConfigured: false,
			facetGroups: [],
			filters: {
				type,
				sort_by: sortBy,
				trending,
				top_rated: topRated,
				with_watch_providers: withWatchProviders,
				with_genres: withGenres,
				with_keywords: withKeywords,
				without_keywords: withoutKeywords,
				with_original_language: withOriginalLanguage,
				certification,
				exclude_in_library: excludeInLibrary
			}
		};
	}

	try {
		const systemRegion = await tmdb.getRegion();
		const [
			providersData,
			movieGenresData,
			tvGenresData,
			movieCertifications,
			languagesData,
			networks
		] = await Promise.all([
			tmdb.getWatchProviders('movie', watchRegion || systemRegion) as Promise<{
				results: WatchProvider[];
			} | null>,
			tmdb.fetch('/genre/movie/list') as Promise<{
				genres: { id: number; name: string }[];
			} | null>,
			tmdb.fetch('/genre/tv/list') as Promise<{ genres: { id: number; name: string }[] } | null>,
			tmdb.getCertifications('movie') as Promise<TmdbCertificationsResponse>,
			tmdb.getLanguages().catch(() => [] as { iso_639_1: string; english_name: string }[]),
			tmdb.getNetworks().catch(() => [])
		]);

		const languages = languagesData
			? languagesData
					.map((l) => ({
						code: l.iso_639_1,
						name: l.english_name
					}))
					.filter((l) => l.code)
					.sort((a, b) => a.name.localeCompare(b.name))
			: [];

		// Handle null responses (shouldn't happen since we checked tmdbConfigured, but be safe)
		if (!providersData || !movieGenresData || !tvGenresData) {
			return {
				viewType: 'not_configured' as const,
				tmdbConfigured: false,
				facetGroups: [],
				filters: {
					type,
					sort_by: sortBy,
					trending,
					top_rated: topRated,
					with_watch_providers: withWatchProviders,
					with_genres: withGenres,
					with_original_language: withOriginalLanguage,
					certification,
					exclude_in_library: excludeInLibrary
				}
			};
		}

		const providers = providersData.results.sort((a, b) => a.display_priority - b.display_priority);

		// Combine genres, deduplicate by ID
		const allGenres = new Map<number, { id: number; name: string }>();
		movieGenresData.genres.forEach((g) => allGenres.set(g.id, g));
		tvGenresData.genres.forEach((g) => allGenres.set(g.id, g));
		const genres = Array.from(allGenres.values()).sort((a, b) => a.name.localeCompare(b.name));

		const usCertifications = (
			movieCertifications.certifications[watchRegion || systemRegion] ??
			movieCertifications.certifications[TMDB.DEFAULT_REGION] ??
			[]
		).map((c) => ({
			certification: c.certification,
			meaning: c.meaning,
			order: c.order
		}));

		// The panel is built from the tab's own data: the same declarations
		// render every kind, only the options differ.
		const facetGroups = buildFacetGroups(
			kind,
			effectiveSelection,
			{
				genres,
				providers,
				networks,
				certifications: usCertifications,
				languages,
				musicGenres: []
			},
			facetDefaults
		);

		// Type for paginated TMDB results
		interface TmdbPaginatedResult {
			results: Array<{ id: number } & Record<string, unknown>>;
			page: number;
			total_pages: number;
			total_results: number;
		}

		const trendingHasActiveFilters = hasActiveDiscoverFilters({
			type,
			sortBy,
			withWatchProviders,
			withNetworks,
			withGenres,
			withKeywords,
			withoutKeywords,
			withOriginalLanguage: urlOriginalLanguage,
			minDate,
			maxDate,
			minRating,
			certification,
			releaseStatus
		});

		if (
			(trending === 'day' || trending === 'week') &&
			!trendingHasActiveFilters &&
			!originFilterActive
		) {
			const trendingResults = (await tmdb.fetch(
				`/trending/all/${trending}?page=${page}`
			)) as TmdbPaginatedResult;

			const { results: filteredResults } = await contentFilterPipeline.apply(
				trendingResults.results,
				{ mediaType: 'all', excludeInLibrary, hiddenLibraries }
			);
			const enrichedResults = await enrichWithReleaseDates(filteredResults, systemRegion);

			return {
				viewType: 'grid',
				tmdbConfigured: true,
				results: enrichedResults,
				pagination: {
					page: trendingResults.page,
					total_pages: trendingResults.total_pages,
					total_results: trendingResults.total_results
				},
				facetGroups,
				filters: {
					type,
					sort_by: sortBy,
					trending,
					with_watch_providers: withWatchProviders,
					with_genres: withGenres,
					with_original_language: withOriginalLanguage,
					certification,
					exclude_in_library: excludeInLibrary
				}
			};
		}

		// Curated rows cannot express filters, so top_rated yields to the grid
		// whenever any discover filter is active (same rule as trending).
		if (topRated === 'true' && !trendingHasActiveFilters && !originFilterActive) {
			let endpoint: string;
			if (type === 'movie') {
				endpoint = `/movie/top_rated?page=${page}`;
			} else if (type === 'tv') {
				endpoint = `/tv/top_rated?page=${page}`;
			} else {
				// For 'all', fetch both and combine
				const [moviesData, tvData] = (await Promise.all([
					tmdb.fetch(`/movie/top_rated?page=${page}`),
					tmdb.fetch(`/tv/top_rated?page=${page}`)
				])) as TmdbPaginatedResult[];

				interface VoteRatedItem {
					id: number;
					vote_average?: number;
					media_type?: string;
				}
				const movieResults = moviesData.results.map(
					(m) => ({ ...m, media_type: 'movie' }) as VoteRatedItem
				);
				const tvResults = tvData.results.map((t) => ({ ...t, media_type: 'tv' }) as VoteRatedItem);
				const combinedResults = [...movieResults, ...tvResults].sort(
					(a, b) => (b.vote_average || 0) - (a.vote_average || 0)
				);

				const { results: filteredResults } = await contentFilterPipeline.apply(combinedResults, {
					mediaType: 'all',
					excludeInLibrary,
					hiddenLibraries
				});
				const enrichedResults = await enrichWithReleaseDates(filteredResults, systemRegion);

				return {
					viewType: 'grid',
					tmdbConfigured: true,
					results: enrichedResults,
					pagination: {
						page: 1,
						total_pages: Math.max(moviesData.total_pages, tvData.total_pages),
						total_results: moviesData.total_results + tvData.total_results
					},
					facetGroups,
					filters: {
						type,
						sort_by: sortBy,
						trending,
						with_watch_providers: withWatchProviders,
						with_genres: withGenres,
						with_original_language: withOriginalLanguage,
						certification,
						exclude_in_library: excludeInLibrary
					}
				};
			}

			const topRatedResults = (await tmdb.fetch(endpoint)) as TmdbPaginatedResult;
			const mediaTypeFilter = type === 'movie' ? 'movie' : 'tv';
			const { results: filteredResults } = await contentFilterPipeline.apply(
				topRatedResults.results,
				{ mediaType: mediaTypeFilter, excludeInLibrary, hiddenLibraries }
			);
			const enrichedResults = await enrichWithReleaseDates(filteredResults, systemRegion);

			return {
				viewType: 'grid',
				tmdbConfigured: true,
				results: enrichedResults,
				pagination: {
					page: topRatedResults.page,
					total_pages: topRatedResults.total_pages,
					total_results: topRatedResults.total_results
				},
				facetGroups,
				filters: {
					type,
					sort_by: sortBy,
					trending,
					with_watch_providers: withWatchProviders,
					with_genres: withGenres,
					with_original_language: withOriginalLanguage,
					certification,
					exclude_in_library: excludeInLibrary
				}
			};
		}

		if (nowPlaying === 'true' && !hasActiveDiscoverFilters(params) && !originFilterActive) {
			const nowPlayingResults = (await tmdb.getNowPlaying(
				Number(page) || 1
			)) as unknown as TmdbPaginatedResult;
			const { results: filteredResults } = await contentFilterPipeline.apply(
				nowPlayingResults.results,
				{ mediaType: 'movie', excludeInLibrary, hiddenLibraries }
			);
			const enrichedResults = await enrichWithReleaseDates(filteredResults, systemRegion);

			return {
				viewType: 'grid',
				tmdbConfigured: true,
				results: enrichedResults,
				pagination: {
					page: nowPlayingResults.page,
					total_pages: nowPlayingResults.total_pages,
					total_results: nowPlayingResults.total_results
				},
				facetGroups,
				filters: {
					type,
					sort_by: sortBy,
					trending,
					with_watch_providers: withWatchProviders,
					with_genres: withGenres,
					with_original_language: withOriginalLanguage,
					certification,
					exclude_in_library: excludeInLibrary
				}
			};
		}

		if (isDefaultViewCheck && page === '1' && !originFilterActive) {
			// Fetch sections for the dashboard-style view.
			// Popular/top-rated use /discover/ endpoints so the keyword blocklist
			// injection in tmdb.fetch() fires. Trending and now-playing don't
			// support without_keywords so they remain as dedicated endpoints.
			//
			// Music rides along as a curated shelf - the tab row promises it, so
			// the default view has to show it. The race is deliberate: Deezer's
			// own client waits 8 s, and a slow chart must not hold the dashboard.
			const musicShelfPromise = Promise.race([
				musicLanding()
					.then((landing) => landing?.shelves.find((shelf) => shelf.id === 'topAlbums')?.rows ?? [])
					.catch(() => []),
				new Promise<MusicRowItem[]>((resolve) => setTimeout(() => resolve([]), 1200))
			]);

			const [trendingWeek, popularMovies, popularTV, topRatedMovies, topRatedTV, nowPlayingData] =
				(await Promise.all([
					tmdb.fetch('/trending/all/week'),
					tmdb.fetch('/discover/movie?sort_by=popularity.desc'),
					tmdb.fetch('/discover/tv?sort_by=popularity.desc'),
					tmdb.fetch('/discover/movie?sort_by=vote_average.desc&vote_count.gte=300'),
					tmdb.fetch('/discover/tv?sort_by=vote_average.desc&vote_count.gte=300'),
					tmdb.getNowPlaying()
				])) as TmdbPaginatedResult[];

			// Discover endpoints don't tag media_type - add it so downstream
			// code (library status, filters) can identify the media type.
			popularMovies.results = popularMovies.results.map((r) => ({ ...r, media_type: 'movie' }));
			popularTV.results = popularTV.results.map((r) => ({ ...r, media_type: 'tv' }));
			topRatedMovies.results = topRatedMovies.results.map((r) => ({ ...r, media_type: 'movie' }));
			topRatedTV.results = topRatedTV.results.map((r) => ({ ...r, media_type: 'tv' }));

			// Enrich all sections with library status and filter blocked media
			const [
				filteredTrendingWeek,
				filteredPopularMovies,
				filteredPopularTV,
				filteredTopRatedMovies,
				filteredTopRatedTV,
				filteredNowPlaying
			] = await Promise.all([
				contentFilterPipeline.apply(trendingWeek.results, {
					mediaType: 'all',
					excludeInLibrary,
					hiddenLibraries
				}),
				contentFilterPipeline.apply(popularMovies.results, {
					mediaType: 'movie',
					excludeInLibrary,
					hiddenLibraries
				}),
				contentFilterPipeline.apply(popularTV.results, {
					mediaType: 'tv',
					excludeInLibrary,
					hiddenLibraries
				}),
				contentFilterPipeline.apply(topRatedMovies.results, {
					mediaType: 'movie',
					excludeInLibrary,
					hiddenLibraries
				}),
				contentFilterPipeline.apply(topRatedTV.results, {
					mediaType: 'tv',
					excludeInLibrary,
					hiddenLibraries
				}),
				contentFilterPipeline.apply(nowPlayingData.results, {
					mediaType: 'movie',
					excludeInLibrary,
					hiddenLibraries
				})
			]);

			const [enrichedTrending, enrichedPopularMovies, enrichedTopRatedMovies, enrichedNowPlaying] =
				await Promise.all([
					enrichWithReleaseDates(filteredTrendingWeek.results, systemRegion),
					enrichWithReleaseDates(filteredPopularMovies.results, systemRegion),
					enrichWithReleaseDates(filteredTopRatedMovies.results, systemRegion),
					enrichWithReleaseDates(filteredNowPlaying.results, systemRegion)
				]);

			const topAlbums = markMusicRowsInLibrary(await musicShelfPromise, hiddenLibraries);

			return {
				viewType: 'dashboard',
				tmdbConfigured: true,
				sections: {
					trendingWeek: enrichedTrending,
					popularMovies: enrichedPopularMovies,
					popularTV: filteredPopularTV.results,
					topRatedMovies: enrichedTopRatedMovies,
					topRatedTV: filteredTopRatedTV.results,
					nowPlaying: enrichedNowPlaying,
					topAlbums
				},
				facetGroups,
				filters: {
					type,
					sort_by: sortBy,
					trending,
					with_watch_providers: withWatchProviders,
					with_genres: withGenres,
					with_original_language: withOriginalLanguage,
					certification,
					exclude_in_library: excludeInLibrary
				}
			};
		} else {
			// Music has no TMDB grammar - and no single grid: the landing is chart
			// shelves (albums, artists, tracks) with genre and record type as
			// filters. A genre is the same chart with an id, so the panel writes
			// the same `with_genres` parameter every other kind uses. There is no
			// year filter: Deezer's chart albums carry no release date to filter
			// on (see the music-record-type facet's note in defs.ts).
			if (type === 'music') {
				const genreIds = idsFrom(selection.music_genre);
				const recordTypes = stringIdsFrom(selection.music_record_type);
				const landing = await musicLanding(genreIds, undefined, { recordTypes });
				const musicGenres = landing?.genres ?? (await musicGenreOptions());

				// Deezer unreachable: keep the old chart grid rather than an empty
				// landing. The source carries its own last-good cache, so this only
				// fires on a cold failure.
				let musicRows: Record<string, unknown>[] = [];
				let musicPagination = { page: parseInt(page), total_pages: 0, total_results: 0 };
				if (!landing) {
					const musicSource = catalogSourceForKind('music');
					if (musicSource) {
						const music = await musicSource.discover({
							page: parseInt(page),
							withGenres: genreIds.join(','),
							withRecordType: recordTypes.join(',')
						});
						if (music) {
							musicRows = markMusicRowsInLibrary(musicLegacyRows(music.items), hiddenLibraries);
							musicPagination = music.pagination;
						}
					}
				}

				const musicFacets = buildFacetGroups(
					kind,
					effectiveSelection,
					{ ...EMPTY_FACET_OPTIONS, musicGenres },
					facetDefaults
				);

				const shelves = (landing?.shelves ?? []).map((shelf) => ({
					...shelf,
					rows: markMusicRowsInLibrary(shelf.rows, hiddenLibraries)
				}));

				return {
					viewType: landing ? ('music' as const) : ('grid' as const),
					tmdbConfigured: true,
					shelves,
					activeGenreName: landing?.activeGenreName ?? null,
					musicGenres,
					results: musicRows,
					pagination: musicPagination,
					facetGroups: musicFacets,
					filters: {
						type,
						sort_by: sortBy,
						trending,
						with_watch_providers: withWatchProviders,
						with_genres: withGenres,
						with_original_language: withOriginalLanguage,
						certification,
						exclude_in_library: excludeInLibrary
					}
				};
			}
			// Use shared logic
			const { results, pagination } = await getDiscoverResults({
				type,
				page,
				sortBy,
				trending,
				withWatchProviders,
				watchRegion,
				withNetworks,
				withGenres,
				withKeywords,
				withoutKeywords,
				withOriginalLanguage,
				minDate,
				maxDate,
				minRating,
				certification,
				releaseStatus,
				region: systemRegion
			});

			// Enrich results with library status and filter blocked media
			const mediaTypeFilter = type === 'movie' ? 'movie' : type === 'tv' ? 'tv' : 'all';
			const { results: filteredResults } = await contentFilterPipeline.apply(results, {
				mediaType: mediaTypeFilter,
				excludeInLibrary,
				hiddenLibraries
			});
			const enrichedResults = await enrichWithReleaseDates(filteredResults, systemRegion);
			const releaseStatuses = parseReleaseStatuses(releaseStatus);

			return {
				viewType: 'grid',
				tmdbConfigured: true,
				results: enrichedResults.filter((row) => matchesReleaseStatus(row, releaseStatuses)),
				pagination,
				facetGroups,
				filters: {
					type,
					sort_by: sortBy,
					trending,
					with_watch_providers: withWatchProviders,
					with_genres: withGenres,
					with_original_language: withOriginalLanguage,
					certification,
					exclude_in_library: excludeInLibrary
				}
			};
		}
	} catch (e) {
		logger.error({ err: e, ...{ type, sortBy } }, 'Discover load error');
		return {
			viewType: 'error',
			tmdbConfigured: true,
			error: 'Failed to load content',
			facetGroups: [],
			filters: {
				type,
				sort_by: sortBy,
				trending,
				top_rated: topRated,
				with_watch_providers: withWatchProviders,
				with_genres: withGenres,
				with_keywords: withKeywords,
				without_keywords: withoutKeywords,
				with_original_language: withOriginalLanguage,
				certification,
				exclude_in_library: excludeInLibrary
			}
		};
	}
}
