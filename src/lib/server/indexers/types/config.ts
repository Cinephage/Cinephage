/**
 * Indexer Configuration Types
 *
 * Defines the structure for configured indexer instances stored in the database.
 * This is an indexer definition + user configuration.
 */

import type {
	IndexerProtocol,
	TorrentProtocolSettings,
	UsenetProtocolSettings,
	StreamingProtocolSettings
} from './protocol';
import type { NewznabCategory } from '#lib/server/indexers/newznab/types.js';

// =============================================================================
// INDEXER CONFIG
// =============================================================================

/**
 * Indexer configuration stored in database.
 * Represents a user-configured instance of an indexer definition.
 */
export interface IndexerConfig {
	/** Unique instance ID (UUID) */
	id: string;
	/** User-provided display name */
	name: string;
	/** Definition ID this instance is based on */
	definitionId: string;
	/** Whether the indexer is enabled (user preference) */
	enabled: boolean;
	/**
	 * Upstream enabled state mirrored from Prowlarr on each sync.
	 * null = not managed by Prowlarr (Jackett / manual) - no upstream restriction.
	 * false = Prowlarr has this indexer disabled; search and health polling are locked out
	 *         regardless of the user's `enabled` preference.
	 */
	upstreamEnabled?: boolean | null;
	/**
	 * True when sync detected the indexer is no longer present in the upstream service.
	 * Shows a "Deleted" badge in the UI; excluded from searches.
	 * Cleared automatically if the indexer re-appears in a subsequent sync.
	 */
	orphaned?: boolean;
	/**
	 * True for indexers owned by a built-in subsystem (e.g. the CinephageAPI
	 * library-streaming module owns the cinephage-stream row). These rows
	 * are non-deletable via the indexers page; their config is managed by
	 * the owning subsystem. See schema.ts:223 for the source of truth.
	 */
	isBuiltIn?: boolean;
	/** Base URL (can override definition default) */
	baseUrl: string;
	/** Alternative/fallback URLs (tried in order if primary fails) */
	alternateUrls: string[];
	/** Priority (1-100, lower = higher priority) */
	priority: number;
	/**
	 * User override for max requests/minute sent to this indexer. Overrides the
	 * definition's `requestdelay` (if any) and the generic default. undefined/null
	 * = use definition/default behavior.
	 */
	rateLimitPerMinute?: number | null;
	/** Most requests a day (UTC). Null = no limit. */
	dailyRequestLimit?: number | null;
	/** Most grabs a day (UTC). Null = no limit. */
	dailyGrabLimit?: number | null;
	/** Protocol type */
	protocol: IndexerProtocol;

	// Search capability toggles
	/** Whether automatic search is enabled */
	enableAutomaticSearch: boolean;
	/** Whether interactive/manual search is enabled */
	enableInteractiveSearch: boolean;
	/** Whether the release feed sync asks this indexer. Undefined = yes. */
	enableReleaseFeed?: boolean;

	// User-provided authentication settings
	/** Raw settings from user (apiKey, cookie, etc.) */
	settings?: Record<string, string | boolean | number | undefined>;

	// Newznab/Torznab category data
	/** Categories reported by the indexer's live caps (populated on first search after save). */
	cachedCategories?: NewznabCategory[];
	/** Extra Newznab category IDs to include in all searches beyond content-type defaults. */
	additionalCategories?: number[];

	// Protocol-specific settings (stored separately for clarity)
	/** Torrent-specific settings (if protocol === 'torrent') */
	torrentSettings?: TorrentProtocolSettings;
	/** Usenet-specific settings (if protocol === 'usenet') */
	usenetSettings?: UsenetProtocolSettings;
	/** Streaming-specific settings (if protocol === 'streaming') */
	streamingSettings?: StreamingProtocolSettings;

	// ==========================================================================
	// FLAT BRIDGE FIELDS (convenience pass-through for create/update operations)
	// Canonical storage is in the protocol-specific settings objects above.
	// These exist so callers don't need to construct nested settings objects.
	// ==========================================================================

	/** @deprecated Use torrentSettings.minimumSeeders */
	minimumSeeders?: number;
	/** @deprecated Use torrentSettings.seedRatio */
	seedRatio?: string | null;
	/** @deprecated Use torrentSettings.seedTime */
	seedTime?: number | null;
	/** @deprecated Use torrentSettings.packSeedTime */
	packSeedTime?: number | null;
	/** @deprecated Use torrentSettings.rejectDeadTorrents */
	rejectDeadTorrents?: boolean;
	/** @deprecated Use usenetSettings.minimumCompletionPercentage */
	minimumCompletionPercentage?: number;
	/** @deprecated Use usenetSettings.rejectPasswordProtected */
	rejectPasswordProtected?: boolean;
}

// =============================================================================
// STATUS TYPES
// =============================================================================

/**
 * Health status levels
 */
export type HealthStatus = 'healthy' | 'warning' | 'failing' | 'disabled';

/**
 * Indexer runtime status (health, failures, etc.)
 */
export interface IndexerStatus {
	/** Indexer ID */
	indexerId: string;
	/** Current health status */
	health: HealthStatus;
	/** Whether enabled by user */
	isEnabled: boolean;
	/** Whether auto-disabled due to failures */
	isDisabled: boolean;
	/** When auto-disabled until (if applicable) */
	disabledUntil?: Date;
	/** Consecutive failure count */
	consecutiveFailures: number;
	/** Total requests made */
	totalRequests: number;
	/** Total failures */
	totalFailures: number;
	/** Last successful request */
	lastSuccess?: Date;
	/** Last failed request */
	lastFailure?: Date;
	/** Average response time in ms */
	avgResponseTime?: number;
	/** Recent failures with messages */
	recentFailures: Array<{
		timestamp: Date;
		message: string;
		requestUrl?: string;
	}>;
}

// =============================================================================
// COMBINED TYPES FOR UI
// =============================================================================

/**
 * Indexer with status for UI display
 */
export interface IndexerWithStatus extends IndexerConfig {
	/** Runtime status */
	status?: IndexerStatus;
	/** Definition display name (if different from instance name) */
	definitionName?: string;
}

/**
 * Filter state for indexer list
 */
export interface IndexerFilters {
	/** Filter by protocol */
	protocol: IndexerProtocol | 'all';
	/** Filter by enabled/disabled status */
	status: 'all' | 'enabled' | 'disabled';
	/** Text search */
	search: string;
}

/**
 * Sort options for indexer list
 */
export interface IndexerSort {
	/** Field to sort by */
	field: 'name' | 'priority' | 'health' | 'protocol';
	/** Sort direction */
	direction: 'asc' | 'desc';
}
