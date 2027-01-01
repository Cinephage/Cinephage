/**
 * Smart-list display vocabulary: media/source labels, the one-line recipe and
 * the refresh wording shared by the hub cards, the owner page and the list page.
 */
import * as m from '#lib/paraglide/messages.js';
import { formatDisplayDate } from './format.js';
import { localLanguageName } from './language-names.js';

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

/** TMDB genre ids, for the recipe chips and item cards (English TMDB names). */
const TMDB_GENRE_NAMES: Record<number, string> = {
	28: 'Action',
	12: 'Adventure',
	16: 'Animation',
	35: 'Comedy',
	80: 'Crime',
	99: 'Documentary',
	18: 'Drama',
	10751: 'Family',
	14: 'Fantasy',
	36: 'History',
	27: 'Horror',
	10402: 'Music',
	9648: 'Mystery',
	10749: 'Romance',
	878: 'Science Fiction',
	10770: 'TV Movie',
	53: 'Thriller',
	10752: 'War',
	37: 'Western',
	10759: 'Action & Adventure',
	10762: 'Kids',
	10763: 'News',
	10764: 'Reality',
	10765: 'Sci-Fi & Fantasy',
	10766: 'Soap',
	10767: 'Talk',
	10768: 'War & Politics'
};

/** Genre names for a list item's genre ids, joined up to `limit`. */
export function smartListGenreNames(ids: number[] | null | undefined, limit = 3): string {
	return (ids ?? [])
		.map((id) => TMDB_GENRE_NAMES[id])
		.filter((name): name is string => Boolean(name))
		.slice(0, limit)
		.join(', ');
}

export interface SmartListFactsInput extends SmartListDisplayInput {
	itemLimit?: number | null;
	refreshIntervalHours?: number | null;
	autoAddLimit?: number | null;
	/** Music: what adding a pick covers. */
	addScope?: string | null;
	minimumAvailability?: string | null;
	externalSourceConfig?: {
		recentShare?: number;
		songLimit?: number;
		albumLimit?: number;
		releaseTypes?: string[];
		lookbackDays?: number;
	} | null;
	scoringProfileName?: string | null;
}

/** One labelled fact for the "How this list builds itself" line. */
export interface SmartListFact {
	label: string;
	value: string;
}

function scopeLabel(scope: string): string {
	if (scope === 'artist') return m.smartlists_scope_artist();
	if (scope === 'album') return m.smartlists_scope_album();
	return m.smartlists_scope_track();
}

function tvStatusLabel(value: string): string {
	switch (value) {
		case '0':
			return m.smartlists_filter_returningSeries();
		case '1':
			return m.smartlists_filter_planned();
		case '2':
			return m.smartlists_filter_inProduction();
		case '3':
			return m.smartlists_filter_ended();
		case '4':
			return m.smartlists_filter_canceled();
		case '5':
			return m.smartlists_filter_pilot();
		default:
			return value;
	}
}

function availabilityLabel(value: string): string {
	switch (value) {
		case 'released':
			return m.smartlists_facts_availReleased();
		case 'digital':
			return m.smartlists_facts_availDigital();
		case 'physical':
			return m.smartlists_facts_availPhysical();
		case 'inCinemas':
			return m.smartlists_facts_availCinemas();
		default:
			return value;
	}
}

function languageName(code: string): string {
	try {
		return localLanguageName(code);
	} catch {
		return code;
	}
}

/** "Movie list", "TV list" or "Music list": the kind chip on the list page. */
export function smartListKindLabel(list: SmartListDisplayInput): string {
	if (list.mediaType === 'music') return m.smartlists_kind_music();
	if (list.mediaType === 'tv') return m.smartlists_kind_tv();
	return m.smartlists_kind_movie();
}

/** What auto-add does on each refresh, in one line for the recipe strip. */
export function smartListAutoNote(list: SmartListFactsInput): string {
	const mode = list.autoAddBehavior ?? 'disabled';
	if (mode === 'disabled') return m.smartlists_note_off();
	const count = list.autoAddLimit ?? 10;
	const music = list.mediaType === 'music';
	if (mode === 'add_and_search') {
		return music
			? m.smartlists_note_addSearchMusic({ count })
			: m.smartlists_note_addSearch({ count });
	}
	return music ? m.smartlists_note_addOnlyMusic({ count }) : m.smartlists_note_addOnly({ count });
}

/**
 * The labelled facts behind a list's recipe: the same set the list page shows
 * as chips and the editor shows live while the list is being built.
 */
export function smartListFacts(list: SmartListFactsInput): SmartListFact[] {
	const facts: SmartListFact[] = [];
	const filters = (list.filters ?? {}) as Record<string, unknown>;
	const cfg = list.externalSourceConfig ?? {};
	const num = (value: unknown) =>
		typeof value === 'number' && Number.isFinite(value) ? value : undefined;
	const text = (value: unknown) =>
		typeof value === 'string' && value.trim() ? value.trim() : undefined;
	const listOf = (value: unknown) => (Array.isArray(value) ? value : []);

	if (list.mediaType === 'music') {
		if (list.listSourceType === 'user-listening') {
			facts.push({
				label: m.smartlists_music_recentWeight(),
				value: m.smartlists_music_recentValue({ value: cfg.recentShare ?? 50 })
			});
			if (cfg.songLimit !== undefined || cfg.albumLimit !== undefined) {
				facts.push({
					label: m.smartlists_controls_eachLabel(),
					value: m.smartlists_controls_eachValue({
						songs: cfg.songLimit ?? 0,
						albums: cfg.albumLimit ?? 0
					})
				});
			}
		}
		if (list.listSourceType === 'musicbrainz-new-releases') {
			const parts: string[] = [];
			parts.push(cfg.releaseTypes?.length ? cfg.releaseTypes.join(', ') : 'Album, EP');
			if (cfg.lookbackDays) parts.push(m.smartlists_facts_lastDays({ count: cfg.lookbackDays }));
			facts.push({ label: m.smartlists_music_releaseTypes(), value: parts.join(' · ') });
		}
		if (list.addScope) {
			facts.push({ label: m.smartlists_scope_short(), value: scopeLabel(list.addScope) });
		}
		if (list.scoringProfileName) {
			facts.push({
				label: m.smartlists_settings_scoringProfile(),
				value: list.scoringProfileName
			});
		}
	} else if (list.listSourceType === 'tmdb-discover') {
		facts.push({
			label: m.smartlists_facts_sortedBy(),
			value: smartListSortLabel(list.sortBy)
		});

		const yearMin = num(filters.yearMin);
		const yearMax = num(filters.yearMax);
		if (yearMin && yearMax) {
			facts.push({
				label: m.smartlists_facts_years(),
				value: m.smartlists_facts_yearsRange({ min: yearMin, max: yearMax })
			});
		} else if (yearMin) {
			facts.push({
				label: m.smartlists_facts_years(),
				value: m.smartlists_facts_yearsFrom({ min: yearMin })
			});
		} else if (yearMax) {
			facts.push({
				label: m.smartlists_facts_years(),
				value: m.smartlists_facts_yearsUpTo({ max: yearMax })
			});
		}

		const voteAverageMin = num(filters.voteAverageMin);
		const voteCountMin = num(filters.voteCountMin);
		if (voteAverageMin || voteCountMin) {
			const parts: string[] = [];
			if (voteAverageMin) parts.push(`${voteAverageMin}+`);
			if (voteCountMin) parts.push(m.smartlists_facts_votes({ count: voteCountMin }));
			facts.push({ label: m.smartlists_facts_rating(), value: parts.join(' · ') });
		}

		const withGenres = listOf(filters.withGenres).filter(
			(value): value is number => typeof value === 'number'
		);
		if (withGenres.length) {
			facts.push({
				label: m.smartlists_facts_genres(),
				value: smartListGenreNames(withGenres, withGenres.length)
			});
		}
		const withoutGenres = listOf(filters.withoutGenres).filter(
			(value): value is number => typeof value === 'number'
		);
		if (withoutGenres.length) {
			facts.push({
				label: m.smartlists_facts_excludeGenres(),
				value: smartListGenreNames(withoutGenres, withoutGenres.length)
			});
		}

		const language = text(filters.withOriginalLanguage);
		if (language) {
			facts.push({ label: m.smartlists_facts_language(), value: languageName(language) });
		}

		const runtimeMin = num(filters.runtimeMin);
		const runtimeMax = num(filters.runtimeMax);
		if (runtimeMin && runtimeMax) {
			facts.push({
				label: m.smartlists_facts_runtime(),
				value: m.smartlists_facts_runtimeRange({ min: runtimeMin, max: runtimeMax })
			});
		} else if (runtimeMin) {
			facts.push({
				label: m.smartlists_facts_runtime(),
				value: m.smartlists_facts_runtimeMin({ min: runtimeMin })
			});
		} else if (runtimeMax) {
			facts.push({
				label: m.smartlists_facts_runtime(),
				value: m.smartlists_facts_runtimeMax({ max: runtimeMax })
			});
		}

		const status = text(filters.withStatus);
		if (status) {
			facts.push({ label: m.smartlists_facts_status(), value: tvStatusLabel(status) });
		}

		const certification = text(filters.certification);
		if (certification) {
			facts.push({ label: m.smartlists_facts_ageRating(), value: certification });
		}

		const peopleCount = listOf(filters.withCast).length + listOf(filters.withCrew).length;
		if (peopleCount) {
			facts.push({
				label: m.smartlists_facts_people(),
				value: m.smartlists_facts_peopleCount({ count: peopleCount })
			});
		}

		const keywordCount =
			listOf(filters.withKeywords).length + listOf(filters.withoutKeywords).length;
		if (keywordCount) {
			facts.push({
				label: m.smartlists_facts_keywords(),
				value: m.smartlists_facts_keywordCount({ count: keywordCount })
			});
		}

		const providers = listOf(filters.withWatchProviders);
		if (providers.length) {
			facts.push({
				label: m.smartlists_facts_streaming(),
				value: m.smartlists_facts_streamingValue({
					count: providers.length,
					region: text(filters.watchRegion) ?? 'US'
				})
			});
		}

		if (list.excludeInLibrary) {
			facts.push({ label: m.smartlists_facts_library(), value: m.smartlists_facts_skipped() });
		}

		if (list.mediaType === 'movie') {
			const availability = text(list.minimumAvailability);
			if (availability) {
				facts.push({
					label: m.smartlists_facts_availability(),
					value: availabilityLabel(availability)
				});
			}
		}
	}

	if (list.itemLimit) {
		facts.push({
			label: m.smartlists_facts_maxItems(),
			value: m.smartlists_facts_items({ count: list.itemLimit })
		});
	}
	facts.push({
		label: m.smartlists_facts_refresh(),
		value: smartListIntervalLabel(list.refreshIntervalHours ?? 24)
	});
	facts.push({ label: m.smartlists_facts_autoAdd(), value: autoAddFactValue(list) });
	return facts;
}

function autoAddFactValue(list: SmartListFactsInput): string {
	const mode = list.autoAddBehavior ?? 'disabled';
	if (mode === 'disabled') return m.smartlists_facts_autoAddOff();
	const label =
		mode === 'add_and_search'
			? m.smartlists_settings_autoSearchAddAndSearch()
			: m.smartlists_settings_autoSearchAddOnly();
	return `${label} · ${m.smartlists_facts_perRefresh({ count: list.autoAddLimit ?? 10 })}`;
}
