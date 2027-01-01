/**
 * Smart Lists Types
 */

import type {
	SmartListFilters,
	SmartListRecord,
	SmartListItemRecord,
	SmartListRefreshHistoryRecord
} from '#lib/server/db/schema.js';
import type { DiscoverKindId } from '#lib/media-kinds/registry.js';
import type { CsvImportSnapshot } from './import/types.js';

// Re-export schema types
export type {
	SmartListFilters,
	SmartListRecord,
	SmartListItemRecord,
	SmartListRefreshHistoryRecord
};

export type SmartListSortBy =
	| 'popularity.desc'
	| 'popularity.asc'
	| 'vote_average.desc'
	| 'vote_average.asc'
	| 'primary_release_date.desc'
	| 'primary_release_date.asc'
	| 'first_air_date.desc'
	| 'first_air_date.asc'
	| 'revenue.desc'
	| 'revenue.asc'
	| 'title.asc'
	| 'title.desc';

export type AutoAddBehavior = 'disabled' | 'add_only' | 'add_and_search';
export type SmartListMediaType = DiscoverKindId | 'music';
export type RefreshStatus = 'running' | 'success' | 'partial' | 'failed';
export type ListSourceType =
	| 'tmdb-discover'
	| 'external-json'
	| 'trakt-list'
	| 'custom-manual'
	| 'playlist'
	| 'musicbrainz-new-releases'
	| 'user-listening';

export interface CreateSmartListInput {
	name: string;
	description?: string;
	mediaType: SmartListMediaType;
	/** Owner for a per-user music list (`user-listening`); omitted for shared lists. */
	userId?: string | null;
	filters: SmartListFilters;
	sortBy?: SmartListSortBy;
	itemLimit?: number;
	excludeInLibrary?: boolean;
	showUpgradeableOnly?: boolean;
	excludedTmdbIds?: number[];
	scoringProfileId?: string;
	autoAddBehavior?: AutoAddBehavior;
	rootFolderId?: string;
	autoAddMonitored?: boolean;
	/** Max items one refresh may auto-add. Defaults to 10. */
	autoAddLimit?: number;
	/** Music only: what adding a pick covers (track / album / artist discography). */
	addScope?: 'track' | 'album' | 'artist';
	minimumAvailability?: string;
	wantsSubtitles?: boolean;
	languageProfileId?: string;
	refreshIntervalHours?: number;
	enabled?: boolean;
	listSourceType?: ListSourceType;
	externalSourceConfig?: {
		url?: string;
		headers?: Record<string, unknown>;
		listId?: string;
		username?: string;
		trackLimit?: number;
		releaseTypes?: string[];
		lookbackDays?: number;
		artistLimit?: number;
		recentShare?: number;
		songLimit?: number;
		albumLimit?: number;
		csvImport?: CsvImportSnapshot;
	};
	presetId?: string;
	presetProvider?: string;
	presetSettings?: Record<string, unknown>;
}

export interface UpdateSmartListInput {
	name?: string;
	description?: string | null;
	/** Admin only: who owns the list (null = shared, no owner). */
	userId?: string | null;
	filters?: SmartListFilters;
	sortBy?: SmartListSortBy;
	itemLimit?: number;
	excludeInLibrary?: boolean;
	showUpgradeableOnly?: boolean;
	excludedTmdbIds?: number[];
	scoringProfileId?: string | null;
	autoAddBehavior?: AutoAddBehavior;
	rootFolderId?: string | null;
	autoAddMonitored?: boolean;
	autoAddLimit?: number;
	/** Music only: what adding a pick covers (track / album / artist discography). */
	addScope?: 'track' | 'album' | 'artist';
	minimumAvailability?: string;
	wantsSubtitles?: boolean;
	languageProfileId?: string | null;
	refreshIntervalHours?: number;
	enabled?: boolean;
	listSourceType?: ListSourceType;
	externalSourceConfig?: {
		url?: string;
		headers?: Record<string, unknown>;
		listId?: string;
		username?: string;
		trackLimit?: number;
		releaseTypes?: string[];
		lookbackDays?: number;
		artistLimit?: number;
		recentShare?: number;
		songLimit?: number;
		albumLimit?: number;
		csvImport?: CsvImportSnapshot;
	};
	/** `null` clears the preset (e.g. switching to a custom URL); omitted keeps it. */
	presetId?: string | null;
	presetProvider?: string | null;
	presetSettings?: Record<string, unknown> | null;
}

export interface RefreshResult {
	smartListId: string;
	status: RefreshStatus;
	itemsFound: number;
	itemsNew: number;
	itemsRemoved: number;
	itemsAutoAdded: number;
	/** Music only: how many of itemsAutoAdded were albums and how many were single-track wants. */
	albumsAutoAdded?: number;
	tracksAutoAdded?: number;
	itemsFailed: number;
	failureDetails?: Array<{ tmdbId: number; title: string; error: string }>;
	durationMs: number;
	errorMessage?: string;
}

export interface ItemQueryOptions {
	page?: number;
	limit?: number;
	inLibrary?: boolean | null;
	isExcluded?: boolean;
	includeExcluded?: boolean;
	query?: string;
	/** Hide rows the source no longer has (position 9999). */
	activeOnly?: boolean;
	/** Page order: the list's own order (default), or a column sort for browsing. */
	sort?: SmartListItemSort;
}

export type SmartListItemSort = 'position' | 'rating' | 'newest' | 'title';

/** Counts behind the list page's stat cards and tab badges. */
export interface SmartListStats {
	/** Items in the list, excluded ones not counted. */
	total: number;
	/** Items in the library, excluded ones not counted. */
	inLibrary: number;
	/** In library with a file on disk (or a linked album with a file). */
	onDisk: number;
	/** Auto-added by this list, excluded ones not counted. */
	autoAdded: number;
	excluded: number;
	notInLibrary: number;
}

export interface BulkAddResult {
	added: number;
	failed: number;
	alreadyInLibrary: number;
	errors: Array<{ tmdbId: number | null; title: string; error: string }>;
}
