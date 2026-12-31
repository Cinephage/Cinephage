/**
 * Smart-list display vocabulary: media/source labels, the one-line recipe and
 * the refresh wording shared by the hub cards, the owner page and the list page.
 */
import * as m from '#lib/paraglide/messages.js';
import { formatDisplayDate } from './format.js';

/** Name every new personal listening list gets from ensurePersonalMusicList(). */
export const PERSONAL_LIST_DEFAULT_NAME = 'Your list';

export interface SmartListDisplayInput {
	name?: string;
	mediaType: string;
	listSourceType: string;
	presetProvider?: string | null;
	description?: string | null;
	sortBy?: string | null;
	filters?: unknown;
	excludeInLibrary?: boolean | null;
	autoAddBehavior?: string | null;
}

export function smartListMediaLabel(list: SmartListDisplayInput): string {
	if (list.mediaType === 'music') return m.nav_music();
	if (list.mediaType === 'tv') return m.common_tvShows();
	return m.common_movies();
}

export function smartListSourceLabel(list: SmartListDisplayInput): string {
	if (list.listSourceType === 'external-json') {
		if (list.presetProvider === 'imdb-list') return m.smartlists_source_imdb();
		if (list.presetProvider === 'tmdb-list') return m.smartlists_source_tmdbList();
		if (list.presetProvider === 'trakt-list') return m.smartlists_source_traktList();
		if (list.presetProvider === 'stevenlu') return m.smartlists_source_stevenLu();
		if (list.presetProvider === 'csv-import') return m.smartlists_source_csvImport();
		return m.smartlists_source_external();
	}
	if (list.listSourceType === 'trakt-list') return m.smartlists_source_trakt();
	if (list.listSourceType === 'custom-manual') return m.smartlists_source_manualCuration();
	if (list.listSourceType === 'playlist') return m.smartlists_source_playlist();
	if (list.listSourceType === 'musicbrainz-new-releases') return m.smartlists_source_newReleases();
	if (list.listSourceType === 'user-listening') return m.smartlists_music_listening();
	return m.smartlists_source_tmdbDiscover();
}

/**
 * The name to show: a personal listening list still carrying its default name
 * becomes "<owner>'s listening", so an admin can tell two of them apart.
 */
export function smartListDisplayName(
	list: Pick<SmartListDisplayInput, 'name' | 'listSourceType'>,
	ownerName?: string | null
): string {
	if (
		ownerName &&
		list.listSourceType === 'user-listening' &&
		list.name === PERSONAL_LIST_DEFAULT_NAME
	) {
		return m.smartlists_ownerListeningList({ name: ownerName });
	}
	return list.name ?? '';
}

/** "Movies · TMDB Discover": the one line that tells you what a list is. */
export function smartListKicker(list: SmartListDisplayInput): string {
	return `${smartListMediaLabel(list)} · ${smartListSourceLabel(list)}`;
}

export function smartListSortLabel(sortBy: string | null | undefined): string {
	switch (sortBy) {
		case 'popularity.desc':
			return m.smartlists_sort_mostPopularFirst();
		case 'popularity.asc':
			return m.smartlists_sort_leastPopularFirst();
		case 'vote_average.desc':
			return m.smartlists_sort_highestRatedFirst();
		case 'vote_average.asc':
			return m.smartlists_sort_lowestRatedFirst();
		case 'primary_release_date.desc':
		case 'first_air_date.desc':
			return m.smartlists_sort_newestFirst();
		case 'primary_release_date.asc':
		case 'first_air_date.asc':
			return m.smartlists_sort_oldestFirst();
		case 'title.asc':
			return m.smartlists_sort_titleAZ();
		case 'title.desc':
			return m.smartlists_sort_titleZA();
		default:
			return m.smartlists_sort_customOrder();
	}
}

/** The description to show: the author's words when present, else the rule in one sentence. */
export function smartListRecipe(list: SmartListDisplayInput): string {
	const explicit = list.description?.trim();
	if (explicit) return explicit;

	if (list.mediaType === 'music') {
		if (list.listSourceType === 'user-listening') return m.smartlists_desc_musicListening();
		return list.listSourceType === 'playlist'
			? m.smartlists_desc_musicPlaylist()
			: m.smartlists_desc_musicNewReleases();
	}

	const mediaLabel = smartListMediaLabel(list);
	const autoAddSuffix =
		list.autoAddBehavior !== 'disabled' ? ` ${m.smartlists_desc_autoAddEnabled()}` : '';

	if (list.listSourceType === 'tmdb-discover') {
		const filters = (list.filters ?? {}) as Record<string, unknown>;
		const hints: string[] = [];
		const withGenres = Array.isArray(filters.withGenres) ? filters.withGenres.length : 0;
		const withKeywords = Array.isArray(filters.withKeywords) ? filters.withKeywords.length : 0;
		const yearMin = typeof filters.yearMin === 'number' ? filters.yearMin : undefined;
		const yearMax = typeof filters.yearMax === 'number' ? filters.yearMax : undefined;
		const voteAverageMin =
			typeof filters.voteAverageMin === 'number' ? filters.voteAverageMin : undefined;

		if (withGenres > 0) hints.push(m.smartlists_desc_genreFilters({ count: withGenres }));
		if (withKeywords > 0) hints.push(m.smartlists_desc_keywordFilters({ count: withKeywords }));
		if (yearMin || yearMax) {
			const min = String(yearMin ?? m.smartlists_desc_yearAny());
			const max = String(yearMax ?? m.smartlists_desc_yearAny());
			hints.push(m.smartlists_desc_years({ min, max }));
		}
		if (voteAverageMin !== undefined)
			hints.push(m.smartlists_desc_rated({ rating: String(voteAverageMin) }));
		if (list.excludeInLibrary) hints.push(m.smartlists_desc_excludingInLibrary());

		const hintText = hints.length > 0 ? ` ${hints.slice(0, 2).join(', ')}.` : '.';
		return `${m.smartlists_desc_tmdbDiscover({ media: mediaLabel, sort: smartListSortLabel(list.sortBy) })}.${hintText}${autoAddSuffix}`;
	}

	if (list.listSourceType === 'external-json') {
		return `${m.smartlists_desc_syncedFrom({ source: smartListSourceLabel(list), media: mediaLabel })}.${autoAddSuffix}`;
	}

	if (list.listSourceType === 'trakt-list') {
		return `${m.smartlists_desc_syncedFrom({ source: m.smartlists_source_trakt(), media: mediaLabel })}.${autoAddSuffix}`;
	}

	if (list.listSourceType === 'custom-manual') {
		return `${m.smartlists_desc_manuallyCurated({ media: mediaLabel })}.${autoAddSuffix}`;
	}

	return `${m.smartlists_desc_dynamicList({ media: mediaLabel })}.${autoAddSuffix}`;
}

/** "4h ago", "Just now", or a date once it is older than a week. */
export function formatSmartListRefresh(dateString: string | null): string {
	if (!dateString) return m.smartlists_formatDate_never();
	const date = new Date(dateString);
	const now = new Date();
	const diffMs = now.getTime() - date.getTime();
	const diffMins = Math.floor(diffMs / 60000);
	const diffHours = Math.floor(diffMins / 60);
	const diffDays = Math.floor(diffHours / 24);

	if (diffMins < 1) return m.smartlists_formatDate_justNow();
	if (diffMins < 60) return m.smartlists_formatDate_minutesAgo({ count: diffMins });
	if (diffHours < 24) return m.smartlists_formatDate_hoursAgo({ count: diffHours });
	if (diffDays < 7) return m.smartlists_formatDate_daysAgo({ count: diffDays });
	return formatDisplayDate(dateString);
}

/** "Every hour", "Daily", ... and the raw hours for an interval the editor does not offer. */
export function smartListIntervalLabel(hours: number): string {
	switch (hours) {
		case 1:
			return m.smartlists_settings_everyHour();
		case 6:
			return m.smartlists_settings_every6Hours();
		case 12:
			return m.smartlists_settings_every12Hours();
		case 24:
			return m.smartlists_settings_daily();
		case 48:
			return m.smartlists_settings_every2Days();
		case 168:
			return m.smartlists_settings_weekly();
		default:
			return m.smartlists_card_everyHours({ count: hours });
	}
}
