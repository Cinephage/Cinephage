import { tmdb } from '#lib/server/tmdb.js';
import type { Movie, TVShow, PaginatedResponse } from '#lib/types/tmdb.js';
import { GENRE_MAPPINGS, SEARCH } from '#lib/config/constants.js';
import { hasActiveDiscoverFilters } from '#lib/utils/discoverParams.js';
import { normalizeTmdbLanguage } from '#lib/server/languages/normalize.js';
import { parseReleaseStatuses, releaseStatusQuery } from '#lib/filters/release-status.js';
import { joinIdList, matchOpFromRaw, splitIdList } from '#lib/filters/ops.js';

const MOVIE_TO_TV_GENRES: Record<string, string> = GENRE_MAPPINGS.MOVIE_TO_TV;
const TV_TO_MOVIE_GENRES: Record<string, string[]> = GENRE_MAPPINGS.TV_TO_MOVIE;

/**
 * Rewrite selected genre ids into the vocabulary of the endpoint about to be
 * queried, expanding a genre that means several on the other side.
 *
 * The result is a plain id list: joining it is the caller's job, because the
 * separator is what carries all-of vs any-of and a pre-joined value here is
 * exactly how a mixed, TMDB-meaningless list used to escape.
 */
export function mapGenreIds(ids: readonly string[], targetType: 'movie' | 'tv'): string[] {
	const out = new Set<string>();
	for (const id of ids) {
		if (targetType === 'tv') out.add(MOVIE_TO_TV_GENRES[id] ?? id);
		else for (const movieId of TV_TO_MOVIE_GENRES[id] ?? [id]) out.add(movieId);
	}
	return [...out];
}

export interface DiscoverParams {
	type: string;
	page: string;
	sortBy: string;
	trending?: string | null;
	withWatchProviders: string;
	watchRegion: string;
	withNetworks: string;
	withGenres: string;
	withKeywords: string;
	withoutKeywords: string;
	withOriginalLanguage: string | null;
	minDate: string | null;
	maxDate: string | null;
	minRating: string | null;
	certification: string | null;
	releaseStatus?: string;
	skipKeywordBlocklist?: boolean;
}

/** Stored values that mean "no origin filter" rather than a language. */
const NO_FILTER_MARKERS = new Set(['any', 'all']);

/**
 * Unlike `any`/`all` (which mean "not specified" and fall through to the
 * stored filter), `none` is an explicit override: the viewer asked for every
 * language on this view. The panel's language control clears to this value.
 */
const EXPLICIT_NONE = 'none';

/**
 * Resolve the effective discover `with_original_language` content-origin filter.
 *
 * Order: explicit URL param (passed through unchanged) →
 * `language_settings.discover_original_filter` validated down to a canonical
 * base tag via `normalizeTmdbLanguage` → null.
 *
 * The response locale (`language_settings.metadata_locale` /
 * `global_filters.language`) is deliberately never consulted: response
 * localization and content-origin filtering are separate concerns
 * (language-system spec §5).
 */
export function resolveWithOriginalLanguage(
	urlParam: string | null | undefined,
	storedFilter: string | null | undefined
): string | null {
	const fromUrl = typeof urlParam === 'string' ? urlParam.trim() : '';
	if (fromUrl.toLowerCase() === EXPLICIT_NONE) return null;
	if (fromUrl && !NO_FILTER_MARKERS.has(fromUrl.toLowerCase())) {
		// Normalize at the boundary too: `en-US` → `en`; junk → null (fall
		// through to the stored filter).
		const normalizedUrl = normalizeTmdbLanguage(fromUrl);
		if (normalizedUrl) return normalizedUrl;
	}

	const stored = typeof storedFilter === 'string' ? storedFilter.trim() : '';
	if (!stored || NO_FILTER_MARKERS.has(stored.toLowerCase())) return null;
	return normalizeTmdbLanguage(stored);
}

/**
 * Build the TMDB discover query string for one endpoint.
 *
 * Media-type-specific params gate here: networks are TV-only, certification
 * is movie-only, and dates/sort use each endpoint's own field names.
 */
export function buildDiscoverQuery(
	endpoint: '/discover/movie' | '/discover/tv',
	params: DiscoverParams,
	page: string
): string {
	const isTv = endpoint.endsWith('/tv');
	const queryParams = new URLSearchParams();
	queryParams.set('page', page);

	// Handle Sort Mapping for TV
	let sort = params.sortBy;
	if (isTv) {
		if (sort === 'primary_release_date.desc') sort = 'first_air_date.desc';
		if (sort === 'primary_release_date.asc') sort = 'first_air_date.asc';
		if (sort === 'revenue.desc') sort = 'popularity.desc'; // TV doesn't have revenue sort
	}
	queryParams.set('sort_by', sort);

	if (params.withWatchProviders) {
		// Comma asks for a title on every service at once; pipe for any of
		// them. The separator in the URL already chose one, so pass that on
		// rather than imposing a reading of our own.
		queryParams.set(
			'with_watch_providers',
			joinIdList(splitIdList(params.withWatchProviders), matchOpFromRaw(params.withWatchProviders))
		);
		queryParams.set('watch_region', params.watchRegion);
	}

	if (params.withGenres) {
		const genres = mapGenreIds(splitIdList(params.withGenres), isTv ? 'tv' : 'movie');
		if (genres.length > 0) {
			queryParams.set('with_genres', joinIdList(genres, matchOpFromRaw(params.withGenres)));
		}
	}

	if (params.withKeywords) {
		queryParams.set('with_keywords', params.withKeywords);
	}
	if (params.withoutKeywords) {
		queryParams.set('without_keywords', params.withoutKeywords);
	}

	if (params.withOriginalLanguage) {
		queryParams.set('with_original_language', params.withOriginalLanguage);
	}

	// Networks are a TV concept, and a show airs on one of them or it does
	// not: the pipe (OR) reading is the only one TMDB can answer. The facet
	// declares that single reading, so a legacy comma list lands here as an
	// OR list rather than being reinterpreted as an impossible AND.
	if (params.withNetworks && isTv) {
		const ids = splitIdList(params.withNetworks);
		if (ids.length > 0) queryParams.set('with_networks', joinIdList(ids, 'any'));
	}

	if (params.minDate) {
		if (isTv) queryParams.set('first_air_date.gte', params.minDate);
		else queryParams.set('primary_release_date.gte', params.minDate);
	}
	if (params.maxDate) {
		if (isTv) queryParams.set('first_air_date.lte', params.maxDate);
		else queryParams.set('primary_release_date.lte', params.maxDate);
	}
	if (params.minRating) {
		queryParams.set('vote_average.gte', params.minRating);
		queryParams.set('vote_count.gte', String(SEARCH.MIN_VOTE_COUNT));
	}

	if (params.certification && !isTv) {
		queryParams.set('certification', params.certification);
	}

	const releaseStatuses = isTv ? [] : parseReleaseStatuses(params.releaseStatus);
	if (releaseStatuses.length > 0) {
		for (const [key, value] of Object.entries(releaseStatusQuery(releaseStatuses))) {
			queryParams.set(key, value);
		}
		// Empty: dates of every country. A card falls back to them where the user's own
		// region has none, and the rows are checked against the card's status afterwards.
		queryParams.set('region', '');
	}

	return `${endpoint}?${queryParams.toString()}`;
}

export async function getDiscoverResults(params: DiscoverParams) {
	const {
		type,
		page,
		sortBy,
		trending = null,
		withWatchProviders,
		withGenres,
		withKeywords,
		withoutKeywords,
		withOriginalLanguage,
		minDate,
		maxDate,
		minRating,
		certification,
		withNetworks,
		releaseStatus = '',
		skipKeywordBlocklist = false
	} = params;

	const fetchMovies = () =>
		tmdb.fetch(
			buildDiscoverQuery('/discover/movie', params, page),
			{},
			false,
			skipKeywordBlocklist
		);
	const fetchTV = () =>
		tmdb.fetch(buildDiscoverQuery('/discover/tv', params, page), {}, false, skipKeywordBlocklist);

	let results: (Movie | TVShow)[];
	let totalPages: number;
	let totalResults: number;

	if (
		(trending === 'day' || trending === 'week') &&
		!hasActiveDiscoverFilters({
			type,
			sortBy,
			withWatchProviders,
			withNetworks,
			withGenres,
			withKeywords,
			withoutKeywords,
			withOriginalLanguage,
			minDate,
			maxDate,
			minRating,
			certification,
			releaseStatus
		})
	) {
		const trendingEndpoint = `/trending/all/${trending}`;
		const url = `${trendingEndpoint}?page=${encodeURIComponent(page)}`;
		const data = (await tmdb.fetch(url)) as PaginatedResponse<Movie | TVShow>;
		results = data.results;
		totalPages = data.total_pages;
		totalResults = data.total_results;
	} else if (
		(type === 'tv' && certification) ||
		((type === 'tv' || withNetworks) && releaseStatus)
	) {
		// Certification and release status exist for movies only.
		results = [];
		totalPages = 0;
		totalResults = 0;
	} else if (type === 'tv' || withNetworks) {
		// Networks are a TV-only filter: an active network filter narrows an
		// 'all' or 'movie' view down to the TV endpoint.
		const data = (await fetchTV()) as PaginatedResponse<TVShow>;
		results = data.results.map((t) => ({ ...t, media_type: 'tv' }));
		totalPages = data.total_pages;
		totalResults = data.total_results;
	} else if (type === 'movie' || certification || releaseStatus) {
		const data = (await fetchMovies()) as PaginatedResponse<Movie>;
		results = data.results.map((m) => ({ ...m, media_type: 'movie' }));
		totalPages = data.total_pages;
		totalResults = data.total_results;
	} else {
		const [movies, tv] = await Promise.all([
			fetchMovies() as Promise<PaginatedResponse<Movie>>,
			fetchTV() as Promise<PaginatedResponse<TVShow>>
		]);

		const movieResults = movies.results.map((m) => ({ ...m, media_type: 'movie' }) as Movie);
		const tvResults = tv.results.map((t) => ({ ...t, media_type: 'tv' }) as TVShow);

		results = [...movieResults, ...tvResults];

		// Sort combined results
		if (sortBy.includes('popularity')) {
			results.sort((a, b) => (b.popularity || 0) - (a.popularity || 0));
		} else if (sortBy.includes('vote_average')) {
			results.sort((a, b) => (b.vote_average || 0) - (a.vote_average || 0));
		} else if (sortBy.includes('primary_release_date')) {
			results.sort((a, b) => {
				const dateA = new Date(
					(a as Movie).release_date || (a as TVShow).first_air_date || 0
				).getTime();
				const dateB = new Date(
					(b as Movie).release_date || (b as TVShow).first_air_date || 0
				).getTime();
				return sortBy.includes('desc') ? dateB - dateA : dateA - dateB;
			});
		} else {
			// Default fallback
			results.sort((a, b) => (b.popularity || 0) - (a.popularity || 0));
		}

		totalPages = Math.max(movies.total_pages, tv.total_pages);
		totalResults = movies.total_results + tv.total_results;
	}

	return {
		results,
		pagination: {
			page: parseInt(page),
			total_pages: totalPages,
			total_results: totalResults
		}
	};
}
