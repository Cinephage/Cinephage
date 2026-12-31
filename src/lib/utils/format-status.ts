import * as m from '#lib/paraglide/messages.js';

export function formatSeriesStatus(status: string | null): string {
	if (!status) return m.common_unknown();
	const s = status.toLowerCase();
	if (s.includes('returning')) return m.library_libraryMediaTable_continuing();
	if (s.includes('production')) return m.library_libraryMediaTable_inProduction();
	if (s.includes('ended')) return m.library_libraryMediaTable_ended();
	if (s.includes('canceled') || s.includes('cancelled')) {
		return m.library_libraryMediaTable_cancelled();
	}
	if (s === 'planned') return m.smartlists_filter_planned();
	if (s === 'pilot') return m.smartlists_filter_pilot();
	return status;
}

const MOVIE_STATUSES: Record<string, () => string> = {
	rumored: m.tmdb_movieStatus_rumored,
	planned: m.tmdb_movieStatus_planned,
	'in production': m.tmdb_movieStatus_inProduction,
	'post production': m.tmdb_movieStatus_postProduction,
	released: m.tmdb_movieStatus_released,
	canceled: m.tmdb_movieStatus_canceled
};

const SHOW_TYPES: Record<string, () => string> = {
	scripted: m.tmdb_showType_scripted,
	miniseries: m.tmdb_showType_miniseries,
	documentary: m.tmdb_showType_documentary,
	reality: m.tmdb_showType_reality,
	news: m.tmdb_showType_news,
	'talk show': m.tmdb_showType_talkShow,
	video: m.tmdb_showType_video
};

const VIDEO_TYPES: Record<string, () => string> = {
	trailer: m.tmdb_videoType_trailer,
	teaser: m.tmdb_videoType_teaser,
	clip: m.tmdb_videoType_clip,
	featurette: m.tmdb_videoType_featurette,
	'behind the scenes': m.tmdb_videoType_behindTheScenes,
	bloopers: m.tmdb_videoType_bloopers,
	'opening credits': m.tmdb_videoType_openingCredits
};

/** TMDB writes these in English; one that is not known stays as it is. */
const translated = (names: Record<string, () => string>, text: string): string =>
	names[text?.toLowerCase()]?.() ?? text;

export const formatMovieStatus = (status: string) => translated(MOVIE_STATUSES, status);
export const formatShowType = (type: string) => translated(SHOW_TYPES, type);
export const formatVideoType = (type: string) => translated(VIDEO_TYPES, type);

/**
 * Match a stored series status against a library filter key.
 *
 * TMDB stores cancelled shows as "Cancelled" (double-L) while other providers
 * (e.g. AniList) use "Canceled" (single-L), so cancelled matches must accept
 * both spellings.
 */
export function matchesSeriesStatusFilter(status: string | null, filterKey: string): boolean {
	const s = status?.toLowerCase();
	if (!s) return false;

	switch (filterKey) {
		case 'continuing':
			return s === 'returning series' || s === 'in production';
		case 'ended':
			return s === 'ended' || s === 'canceled';
		case 'cancelled':
			return s === 'cancelled' || s === 'canceled';
		default:
			return true;
	}
}

/**
 * Status filter options for the TV library drawer. Kept in one place with the
 * filter predicate so the option list and matching logic stay in sync.
 */
export function seriesStatusFilterOptions(): { value: string; label: string }[] {
	return [
		{ value: 'all', label: m.library_tv_filterAll() },
		{ value: 'continuing', label: m.library_tv_filterContinuing() },
		{ value: 'ended', label: m.library_tv_filterEnded() },
		{ value: 'cancelled', label: m.library_tv_filterCancelled() }
	];
}
