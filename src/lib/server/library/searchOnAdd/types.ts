/**
 * Search On Add - shared types
 */

import type { GrabReason } from '#lib/types/grab-reason.js';
import type {
	IndexerCapabilities,
	IndexerConfig,
	SearchCriteria
} from '#lib/server/indexers/types/index.js';

export type { IndexerCapabilities, IndexerConfig, SearchCriteria };

export interface SearchForMovieParams {
	movieId: string;
	tmdbId: number;
	imdbId?: string | null;
	title: string;
	year?: number;
	scoringProfileId?: string;
	/** Bypass monitoring checks for manual user-triggered searches */
	bypassMonitoring?: boolean;
	/** Recorded as the reason of the grab; derived from the grab when absent */
	grabReason?: GrabReason;
	/** Optional progress callback for real-time updates */
	onProgress?: (
		phase: string,
		message: string,
		progress?: { current: number; total: number }
	) => void;
}

export interface SearchForSeriesParams {
	seriesId: string;
	tmdbId: number;
	tvdbId?: number | null;
	imdbId?: string | null;
	title: string;
	year?: number;
	scoringProfileId?: string;
	monitorType?:
		| 'all'
		| 'future'
		| 'missing'
		| 'existing'
		| 'firstSeason'
		| 'lastSeason'
		| 'recent'
		| 'pilot'
		| 'none';
	/** When true, use interactive search source (bypasses automatic-search-disabled restriction) */
	bypassMonitoring?: boolean;
	/** Recorded as the reason of the grab; derived from the grab when absent */
	grabReason?: GrabReason;
}

export interface GrabResult {
	success: boolean;
	releaseName?: string;
	error?: string;
	queueItemId?: string;
	/** Indexer that supplied the grabbed release, when one was grabbed. */
	indexerId?: string;
	indexerName?: string;
	/** How many distinct indexers answered this search attempt. */
	indexersQueried?: number;
}

/** Parameters for searching a specific episode */
export interface SearchForEpisodeParams {
	episodeId: string;
	/**
	 * Take no season pack, for a caller that searches the episodes of a season
	 * one after the other: each of them could bring a pack of its own.
	 */
	withoutPacks?: boolean;
	/** Bypass monitoring checks for manual user-triggered searches */
	bypassMonitoring?: boolean;
	/** Recorded as the reason of the grab; derived from the grab when absent */
	grabReason?: GrabReason;
}

/** Parameters for searching a season pack */
export interface SearchForSeasonParams {
	seriesId: string;
	seasonNumber: number;
	/** Bypass monitoring checks for manual user-triggered searches */
	bypassMonitoring?: boolean;
	/** Recorded as the reason of the grab; derived from the grab when absent */
	grabReason?: GrabReason;
}

export interface SearchForMissingEpisodesOptions {
	/**
	 * Search only these episodes, for a caller that asked for part of a series.
	 * A pack is taken only when everything it holds is among them.
	 */
	episodeIds?: ReadonlySet<string>;
	/** Bypass monitoring checks for manual user-triggered searches */
	bypassMonitoring?: boolean;
	/** Recorded as the reason of the grab; derived from the grab when absent */
	grabReason?: GrabReason;
	/**
	 * Search strategy for missing episodes.
	 * - 'pack-first': complete/multi-season/single-season packs, then episodes
	 * - 'episode-only': targeted episode searches, but if an entire aired season is missing
	 *   we attempt a single-season pack grab first
	 * - 'auto': use episode-only only when RuTracker/Kinozal is the sole eligible TV indexer
	 */
	searchStrategy?: 'pack-first' | 'episode-only' | 'auto';
	/** Controls which indexers are eligible; 'automatic' for background/on-add, 'interactive' for user-triggered */
	searchSource?: 'automatic' | 'interactive';
}

export interface SearchBulkEpisodesOptions {
	/**
	 * 'interactive' by default, which is what the series page uses. Decides
	 * which indexers are eligible and whether the grabs are flagged as
	 * automatic. Only an automatic grab is checked against the blocklist, so
	 * a search that follows a blocklist entry has to be 'automatic'.
	 */
	searchSource?: 'automatic' | 'interactive';
	/** Leave out what is no longer monitored when it is about to be grabbed. */
	requireMonitored?: boolean;
}

/** Result for a single item in multi-search operations */
export interface AutoSearchItemResult {
	itemId: string;
	itemLabel: string;
	found: boolean;
	grabbed: boolean;
	releaseName?: string;
	error?: string;
	/** Whether this was grabbed via a season pack */
	wasPackGrab?: boolean;
	/** Indexer that supplied the grabbed release, when one was grabbed. */
	indexerId?: string;
	indexerName?: string;
	/** How many distinct indexers answered this search attempt. */
	indexersQueried?: number;
}

/** Result for multi-search operations (missing, bulk) */
export interface MultiSearchResult {
	results: AutoSearchItemResult[];
	summary: {
		searched: number;
		found: number;
		grabbed: number;
		/** Number of season packs grabbed */
		seasonPacksGrabbed?: number;
		/** Number of individual episodes grabbed (not via pack) */
		individualEpisodesGrabbed?: number;
	};
	error?: string;
	/** Additional operational errors collected during fallback attempts */
	errors?: string[];
	/** Season packs that were grabbed */
	seasonPacks?: Array<{
		seasonNumber: number;
		releaseName: string;
		episodesCovered: string[];
	}>;
}
