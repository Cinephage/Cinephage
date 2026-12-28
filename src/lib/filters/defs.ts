import type { KindFilter, KindId } from '#lib/media-kinds/registry.js';
import {
	idsParam,
	keywordsParams,
	numberParam,
	scalarParam,
	seasonalCodec,
	yearRangeParams
} from './codecs.js';
import type { FacetDef, FacetGroupId } from './types.js';

/**
 * The one place a Discover filter is declared.
 *
 * Each entry says which kinds offer it, which control renders it and how it
 * writes the URL. The panel and the server both read this list; nothing
 * outside it may hard-code a filter's parameter name.
 */

export interface SortOptionDef {
	id: string;
	labelKey: string;
}

const POPULARITY: SortOptionDef = {
	id: 'popularity.desc',
	labelKey: 'discover_sort_mostPopular'
};
const RATED: SortOptionDef = { id: 'vote_average.desc', labelKey: 'discover_sort_highestRated' };
const NEWEST: SortOptionDef = {
	id: 'primary_release_date.desc',
	labelKey: 'discover_sort_newestReleases'
};
const REVENUE: SortOptionDef = { id: 'revenue.desc', labelKey: 'discover_sort_highestRevenue' };

/** Sort is a source capability: TV has no revenue sort, music has no sort at all. */
export const SORT_OPTIONS: Record<KindId, readonly SortOptionDef[]> = {
	movie: [POPULARITY, RATED, NEWEST, REVENUE],
	tv: [POPULARITY, RATED, NEWEST],
	music: []
};

const MOVIE_TV: readonly KindId[] = ['movie', 'tv'];

/**
 * The two readings a list facet can offer, declared once: the declaration the
 * panel reads and the codec that writes the URL must not disagree about them.
 */
const ANY_OR_ALL = { default: 'any', choices: ['any', 'all'] } as const;
const ANY_ONLY = { default: 'any', choices: ['any'] } as const;

const SORT: FacetDef = {
	id: 'sort',
	group: 'sort',
	control: 'single',
	kinds: MOVIE_TV,
	defaultValue: 'popularity.desc',
	codec: scalarParam('sort_by')
};

/**
 * Genres are a taste list: picking comedy and horror means "either", which is
 * also the only reading that does not collapse to nothing once a third genre
 * and a rating floor are in play. "All of them" stays available for the person
 * who wants films that are genuinely both.
 */
const GENRES: FacetDef = {
	id: 'genres',
	group: 'content',
	control: 'multi',
	kinds: MOVIE_TV,
	ops: ANY_OR_ALL,
	codec: idsParam('with_genres', { ops: ANY_OR_ALL })
};

const SEASONAL: FacetDef = {
	id: 'seasonal',
	group: 'content',
	control: 'preset',
	kinds: MOVIE_TV,
	codec: seasonalCodec()
};

const KEYWORDS: FacetDef = {
	id: 'keywords',
	group: 'content',
	control: 'keywords',
	kinds: MOVIE_TV,
	codec: keywordsParams('with_keywords', 'without_keywords')
};

const LANGUAGE: FacetDef = {
	id: 'language',
	group: 'content',
	control: 'single',
	kinds: MOVIE_TV,
	// `none` is an explicit override of the instance-level stored origin
	// filter; clearing the control must actually clear the view.
	codec: scalarParam('with_original_language', { clearValue: 'none' })
};

const CERTIFICATION: FacetDef = {
	id: 'certification',
	group: 'content',
	control: 'single',
	kinds: ['movie'],
	codec: scalarParam('certification')
};

/**
 * The status shown on a movie card (digital, in theaters, ...). A movie has
 * exactly one, so several of them can only mean "either".
 */
const RELEASE_STATUS: FacetDef = {
	id: 'release_status',
	group: 'release',
	control: 'multi',
	kinds: ['movie'],
	hideKindHint: true,
	ops: ANY_ONLY,
	codec: idsParam('release_status', { ops: ANY_ONLY })
};

const YEAR: FacetDef = {
	id: 'year',
	group: 'release',
	control: 'range',
	kinds: MOVIE_TV,
	codec: yearRangeParams('primary_release_date.gte', 'primary_release_date.lte')
};

const RATING: FacetDef = {
	id: 'rating',
	group: 'release',
	control: 'slider',
	kinds: MOVIE_TV,
	codec: numberParam('vote_average.gte')
};

/**
 * Streaming services are the same taste list as genres: "on any of my
 * services" is what picking three of them means, and the all-of reading
 * (a title streaming on Netflix AND Prime AND Disney+ at once) is almost
 * always nothing.
 */
const PROVIDERS: FacetDef = {
	id: 'providers',
	group: 'availability',
	control: 'logo-multi',
	kinds: MOVIE_TV,
	ops: ANY_OR_ALL,
	codec: idsParam('with_watch_providers', { ops: ANY_OR_ALL })
};

const NETWORKS: FacetDef = {
	id: 'networks',
	group: 'availability',
	control: 'logo-multi',
	kinds: ['tv'],
	ops: ANY_ONLY,
	codec: idsParam('with_networks', { ops: ANY_ONLY })
};

/**
 * Music's genre is its own facet, not TMDB's with different options: the ids
 * belong to Deezer, so a value must not survive a tab switch into a video
 * kind. `genre` is the parameter the music landing shipped with; it is read
 * as a legacy alias and cleared on write.
 */
const MUSIC_GENRE: FacetDef = {
	id: 'music_genre',
	group: 'content',
	control: 'multi',
	kinds: ['music'],
	ops: ANY_ONLY,
	codec: idsParam('with_genres', { legacy: ['genre'], ops: ANY_ONLY })
};

/**
 * Deezer's record type (album/EP/single/compilation) - string ids, unlike
 * every other list facet, which all carry numeric provider ids.
 */
const MUSIC_RECORD_TYPE: FacetDef = {
	id: 'music_record_type',
	group: 'content',
	control: 'multi',
	kinds: ['music'],
	ops: ANY_ONLY,
	codec: idsParam('with_record_type', { ops: ANY_ONLY })
};

export const ALL_FACETS: readonly FacetDef[] = [
	SORT,
	GENRES,
	SEASONAL,
	KEYWORDS,
	LANGUAGE,
	CERTIFICATION,
	RELEASE_STATUS,
	YEAR,
	RATING,
	PROVIDERS,
	NETWORKS,
	MUSIC_GENRE,
	MUSIC_RECORD_TYPE
];

/** Facet title keys. The server resolves them; this module stays i18n-free. */
export const FACET_LABELS: Record<string, string> = {
	sort: 'discover_filter_sortBy',
	genres: 'common_genres',
	seasonal: 'discover_seasonal_title',
	keywords: 'discover_filter_keywords',
	language: 'discover_filter_originalLanguage',
	certification: 'discover_filter_contentRating',
	release_status: 'discover_filter_releaseStatus',
	year: 'discover_filter_releaseYear',
	rating: 'discover_filter_minRating',
	providers: 'discover_filter_watchProviders',
	networks: 'discover_filter_networks',
	music_genre: 'common_genres',
	music_record_type: 'discover_filter_recordType'
};

/** Bespoke badge wording, where "3 Genres" beats "Genres: 3". */
export const FACET_BADGES: Record<string, string> = {
	genres: 'discover_filterBadgeGenres',
	keywords: 'discover_filterBadgeKeywords',
	providers: 'discover_filterBadgeProviders',
	networks: 'discover_filterBadgeNetworks'
};

export const GROUP_LABELS: Record<FacetGroupId, string> = {
	sort: '',
	content: 'discover_filter_groupContent',
	release: 'discover_filter_groupRelease',
	availability: 'discover_filter_groupAvailability'
};

export const GROUP_ORDER: readonly FacetGroupId[] = ['sort', 'content', 'release', 'availability'];

/**
 * `all` filters the video kinds the All tab actually renders as a grid.
 * Music is a curated shelf there too (the combined dashboard), but its own
 * facets - genre, record type - stay on the dedicated Music tab, where they
 * filter the chart shelves rather than a flat grid. There is no music year
 * facet: Deezer's chart endpoint never returns a release date on its album
 * rows (confirmed live - genre and global charts alike), only `record_type`,
 * so a year range would silently zero out every album rather than filter it.
 */
const ALL_FILTERED_KINDS: readonly KindId[] = ['movie', 'tv'];

export function facetsFor(kind: KindFilter): readonly FacetDef[] {
	if (kind === 'all') {
		return ALL_FACETS.filter((def) => def.kinds.some((id) => ALL_FILTERED_KINDS.includes(id)));
	}
	return ALL_FACETS.filter((def) => def.kinds.includes(kind));
}

export function facetById(id: string): FacetDef | undefined {
	return ALL_FACETS.find((def) => def.id === id);
}
