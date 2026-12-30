/**
 * Unified Task Registry
 *
 * Central registry for ALL tasks in Cinephage - scheduled tasks (interval
 * scheduled, grouped into sections) and manual tasks (maintenance, media
 * player). Provides a single source of truth for task metadata.
 */

/** Task sections the registry can place a definition in. */
export type TaskCategory = 'scheduled' | 'maintenance' | 'player';

/**
 * Unified task definition covering both scheduled and manual tasks
 */
export interface UnifiedTaskDefinition {
	id: string;
	name: string;
	description: string;
	category: TaskCategory;
	/** API endpoint to POST to run this task */
	runEndpoint: string;
	/**
	 * Marks the task as scheduled (auto-run on an interval). The key names its
	 * entry in the legacy monitoringSettings interval map.
	 */
	intervalKey?: string;
	/** For scheduled tasks: default interval in hours */
	defaultIntervalHours?: number;
	/** For scheduled tasks: minimum allowed interval in hours */
	minIntervalHours?: number;
	/** Whether the interval can be edited by users (false for system tasks like pendingRelease) */
	intervalEditable?: boolean;
	/** Whether the task is enabled and should run automatically */
	enabled?: boolean;
}

/**
 * Unified task with runtime status
 */
export interface UnifiedTask extends UnifiedTaskDefinition {
	/** True when the task is interval-scheduled (see isScheduledTaskDefinition). */
	scheduled: boolean;
	lastRunTime: string | null;
	nextRunTime: string | null;
	intervalHours: number | null;
	isRunning: boolean;
	enabled: boolean;
}

/**
 * All scheduled monitoring tasks
 */
const SCHEDULED_TASKS: UnifiedTaskDefinition[] = [
	{
		id: 'missing',
		name: 'Missing Content Search',
		description: 'Search for releases for monitored movies and episodes that are missing files',
		category: 'scheduled',
		runEndpoint: '/api/monitoring/search/missing',
		intervalKey: 'missing_search_interval_hours',
		defaultIntervalHours: 24,
		minIntervalHours: 0.25,
		intervalEditable: true
	},
	{
		id: 'upgrade',
		name: 'Upgrade Search',
		description: 'Search for better quality releases to replace existing files',
		category: 'scheduled',
		runEndpoint: '/api/monitoring/search/upgrade',
		intervalKey: 'upgrade_search_interval_hours',
		defaultIntervalHours: 168, // Weekly
		minIntervalHours: 0.25,
		intervalEditable: true
	},
	{
		id: 'newEpisode',
		name: 'New Episode Check',
		description: 'Search for recently aired episodes of monitored series',
		category: 'scheduled',
		runEndpoint: '/api/monitoring/search/new-episodes',
		intervalKey: 'new_episode_check_interval_hours',
		defaultIntervalHours: 1,
		minIntervalHours: 0.25,
		intervalEditable: true
	},
	{
		id: 'cutoffUnmet',
		name: 'Cutoff Unmet Search',
		description: 'Search for releases for content below the quality profile cutoff',
		category: 'scheduled',
		runEndpoint: '/api/monitoring/search/cutoff-unmet',
		intervalKey: 'cutoff_unmet_search_interval_hours',
		defaultIntervalHours: 24,
		minIntervalHours: 0.25,
		intervalEditable: true
	},
	{
		id: 'releaseFeedSync',
		name: 'Release Feed Sync',
		description: 'Check the newest releases of the indexers for missing content and upgrades',
		category: 'scheduled',
		runEndpoint: '/api/monitoring/search/release-feed',
		intervalKey: 'release_feed_sync_interval_hours',
		defaultIntervalHours: 0.25, // 15 minutes
		minIntervalHours: 0.25,
		intervalEditable: true
	},
	{
		id: 'pendingRelease',
		name: 'Pending Release Processing',
		description: 'Process releases waiting in the delay profile queue',
		category: 'scheduled',
		runEndpoint: '/api/monitoring/search/pending-releases',
		intervalKey: 'pending_release_interval_hours',
		defaultIntervalHours: 0.25, // 15 minutes
		minIntervalHours: 0.25,
		intervalEditable: true
	},
	{
		id: 'smartListRefresh',
		name: 'Smart List Refresh',
		description: 'Check and update smart lists based on their configured refresh intervals',
		category: 'scheduled',
		runEndpoint: '/api/smartlists/refresh-all',
		intervalKey: 'smart_list_refresh_interval_hours',
		defaultIntervalHours: 1, // Hourly
		minIntervalHours: 0.25,
		intervalEditable: true
	},
	{
		id: 'missingSubtitles',
		name: 'Missing Subtitles Search',
		description: 'Download subtitles for media files missing required languages',
		category: 'scheduled',
		runEndpoint: '/api/monitoring/search/missing-subtitles',
		intervalKey: 'missing_subtitles_interval_hours',
		defaultIntervalHours: 6,
		minIntervalHours: 0.25,
		intervalEditable: true
	},
	{
		id: 'subtitleUpgrade',
		name: 'Subtitle Upgrade Search',
		description: 'Search for better-scoring subtitles to replace existing ones',
		category: 'scheduled',
		runEndpoint: '/api/monitoring/search/subtitle-upgrade',
		intervalKey: 'subtitle_upgrade_interval_hours',
		defaultIntervalHours: 24,
		minIntervalHours: 0.25,
		intervalEditable: true
	},
	{
		id: 'library-reconcile',
		name: 'Library Reconciliation',
		description:
			'Reconcile library <-> root folder assignments and heal drift from external changes',
		category: 'scheduled',
		runEndpoint: '/api/library/reconcile',
		intervalKey: 'library_reconcile_interval_hours',
		defaultIntervalHours: 6,
		minIntervalHours: 1,
		intervalEditable: true
	},
	{
		id: 'request-sweep',
		name: 'Request Sweep',
		description:
			'Expire stale pending requests (TTL), re-drive approvals waiting for a writable target, re-check active requests against library availability, and prune read request notifications',
		category: 'scheduled',
		runEndpoint: '/api/monitoring/search/request-sweep',
		intervalKey: 'request_sweep_interval_hours',
		defaultIntervalHours: 1,
		minIntervalHours: 1,
		intervalEditable: true
	},
	{
		id: 'music-stream-match',
		name: 'Match Streamed Music',
		description:
			'Give every streamed track a remembered provider upload, so its first play resolves instead of searching. Stores no audio.',
		category: 'scheduled',
		runEndpoint: '/api/monitoring/search/music-stream-match',
		intervalKey: 'music_stream_match_interval_hours',
		defaultIntervalHours: 24,
		minIntervalHours: 1,
		intervalEditable: true
	},
	{
		id: 'music-catalog-refresh',
		name: 'Refresh Music Catalog',
		description:
			'Keep a local copy of MusicBrainz for library artists, so their pages open without waiting. Each artist is re-read weekly.',
		category: 'scheduled',
		runEndpoint: '/api/monitoring/search/music-catalog-refresh',
		intervalKey: 'music_catalog_refresh_interval_hours',
		defaultIntervalHours: 1,
		minIntervalHours: 1,
		intervalEditable: true
	},
	{
		id: 'music-loudness',
		name: 'Analyze Music Loudness',
		description:
			'Run one EBU R128 pass over new local track files, so playback can level tracks (ReplayGain, -18 LUFS) and show codec, rate and gain. Analyses files only; never changes audio.',
		category: 'scheduled',
		runEndpoint: '/api/monitoring/search/music-loudness',
		intervalKey: 'music_loudness_interval_hours',
		defaultIntervalHours: 24,
		minIntervalHours: 1,
		intervalEditable: true
	},
	{
		id: 'historyCleanup',
		name: 'History Cleanup',
		description: 'Automatically purge old history entries based on the retention period setting',
		category: 'scheduled',
		runEndpoint: '/api/monitoring/search/history-cleanup',
		intervalKey: 'history_cleanup_interval_hours',
		defaultIntervalHours: 24,
		minIntervalHours: 1,
		intervalEditable: false
	},
	{
		id: 'dbBackup',
		name: 'Database Backup',
		description: 'Create a daily backup of the SQLite database to the backups/scheduled folder',
		category: 'scheduled',
		runEndpoint: '/api/settings/system/db-backup/run',
		intervalKey: 'db_backup_interval_hours',
		defaultIntervalHours: 24,
		minIntervalHours: 1,
		intervalEditable: false
	},
	{
		id: 'recycle-bin-cleanup',
		name: 'Recycle Bin Cleanup',
		description:
			'Delete files that have been in the recycle bin for longer than the retention set in File Management. Does nothing while the retention is 0 days.',
		category: 'scheduled',
		runEndpoint: '/api/monitoring/search/recycle-bin-cleanup',
		intervalKey: 'recycle_bin_cleanup_interval_hours',
		defaultIntervalHours: 24,
		minIntervalHours: 1,
		intervalEditable: true
	},
	{
		id: 'watchlist-sync',
		name: 'Watchlist Sync',
		description:
			'Request the titles users add to their linked Trakt and Plex watchlists. Does nothing until someone links one in their profile.',
		category: 'scheduled',
		runEndpoint: '/api/monitoring/search/watchlist-sync',
		intervalKey: 'watchlist_sync_interval_hours',
		defaultIntervalHours: 1,
		minIntervalHours: 1,
		intervalEditable: true
	},
	{
		id: 'library-cleanup',
		name: 'Library Cleanup',
		description:
			'Announce and delete the titles your cleanup rules match. Does nothing until you create a rule and turn it on.',
		category: 'scheduled',
		runEndpoint: '/api/monitoring/search/library-cleanup',
		intervalKey: 'library_cleanup_interval_hours',
		defaultIntervalHours: 24,
		minIntervalHours: 1,
		intervalEditable: true
	},
	{
		id: 'metadata-refresh',
		name: 'Metadata Refresh',
		description:
			'Refresh metadata for all movies and series from TMDB. Updates titles, overviews, posters, air dates, and other metadata that may be missing or outdated, and adds new seasons and episodes of continuing series.',
		category: 'scheduled',
		runEndpoint: '/api/monitoring/search/metadata-refresh',
		intervalKey: 'metadata_refresh_interval_hours',
		defaultIntervalHours: 24,
		// A full metadata refresh fetches TMDB per-episode across the whole library;
		// 24h is a floor, not just a default, to keep that load sane.
		minIntervalHours: 24,
		intervalEditable: true
	},
	{
		id: 'series-airtime-backfill',
		name: 'Broadcast Times',
		description:
			'Fetch broadcast air times and days from TVDB for series that do not have them yet (TMDB does not provide an air time). Needs a TVDB API key.',
		category: 'scheduled',
		runEndpoint: '/api/monitoring/search/series-airtime-backfill',
		intervalKey: 'series_airtime_interval_hours',
		defaultIntervalHours: 24,
		minIntervalHours: 1,
		intervalEditable: true
	}
];

/**
 * Manual maintenance tasks
 */
const MAINTENANCE_TASKS: UnifiedTaskDefinition[] = [
	{
		id: 'library-scan',
		name: 'Library Scan',
		description:
			'Scan root folders for media files. Run this after adding folders or if media is missing.',
		category: 'maintenance',
		runEndpoint: '/api/library/scan'
	},
	{
		id: 'update-strm-urls',
		name: 'Update .strm URLs',
		description:
			'Update all .strm files with the current streaming base URL. Run this after changing your server address, port, or domain.',
		category: 'maintenance',
		runEndpoint: '/api/streaming/strm/update'
	},
	{
		id: 'reprobe-strm-media-info',
		name: 'Reprobe .strm Media Info',
		description:
			'Reprobe existing .strm files to refresh media info, excluding Streamer Profile .strm files.',
		category: 'maintenance',
		runEndpoint: '/api/streaming/strm/reprobe'
	},
	{
		id: 'regenerate-sidecars',
		name: 'Regenerate Sidecar Files',
		description:
			'Regenerate .nfo and poster/fanart sidecar files for the whole library, overwriting existing ones. Useful for backfilling older imports.',
		category: 'maintenance',
		runEndpoint: '/api/library/regenerate-sidecars'
	},
	{
		id: 'fix-media-permissions',
		name: 'Fix Media File Permissions',
		description:
			'Repair media files and folders that were created with restrictive permissions (0700/0600) while the container umask made them unreadable to media servers (issue #617). Only touches entries with no group/other access bits; read-only roots are skipped.',
		category: 'maintenance',
		runEndpoint: '/api/library/fix-media-permissions'
	},
	{
		id: 'original-language-backfill',
		name: 'Original Language Backfill',
		description:
			'Fill in the original language for movies and series that are missing it (typically imported before this data was tracked) by fetching their TMDB details. Safe to re-run; already-populated items are skipped.',
		category: 'maintenance',
		runEndpoint: '/api/monitoring/search/original-language-backfill'
	},
	{
		id: 'release-event-backfill',
		name: 'Release Events Backfill',
		description:
			'Populate per-region release events (theatrical, digital, physical, TV) for movies that have none, from TMDB. Resumable: each run picks up where the last one stopped, so it is safe to re-run and to cancel mid-way.',
		category: 'maintenance',
		runEndpoint: '/api/monitoring/search/release-event-backfill'
	},
	{
		id: 'rotate-credentials',
		name: 'Rotate Credential Encryption',
		description:
			'Re-encrypt every stored credential (download clients, indexers, subtitle providers, Live TV, metadata API keys, NNTP) under the current encryption master key. Run this after changing the master key with the old key listed in ENCRYPTION_PREVIOUS_KEYS, then remove the fallback variable.',
		category: 'maintenance',
		runEndpoint: '/api/settings/system/rotate-credentials'
	}
];

/**
 * Media player tasks (scheduled): library work that feeds the player surface.
 */
const PLAYER_TASKS: UnifiedTaskDefinition[] = [
	{
		id: 'generate-trickplay',
		name: 'Generate Trickplay Previews',
		description:
			'Build scrub-preview sprite sheets for every local library movie and episode file that is missing or has stale previews. Safe to re-run; up-to-date files are skipped.',
		category: 'player',
		runEndpoint: '/api/monitoring/search/generate-trickplay',
		intervalKey: 'trickplay_generate_interval_hours',
		defaultIntervalHours: 24,
		minIntervalHours: 1,
		intervalEditable: true
	}
];

/**
 * All task definitions combined
 */
export const UNIFIED_TASK_DEFINITIONS: UnifiedTaskDefinition[] = [
	...SCHEDULED_TASKS,
	...MAINTENANCE_TASKS,
	...PLAYER_TASKS
];

/**
 * Get a task definition by ID
 */
export function getUnifiedTaskById(id: string): UnifiedTaskDefinition | undefined {
	return UNIFIED_TASK_DEFINITIONS.find((t) => t.id === id);
}

/**
 * Get all tasks in a category
 */
export function getUnifiedTasksByCategory(category: TaskCategory): UnifiedTaskDefinition[] {
	return UNIFIED_TASK_DEFINITIONS.filter((t) => t.category === category);
}

/**
 * True when the definition is scheduled (interval based) rather than manual.
 * Section (`category`) and schedule are independent: a scheduled task can live
 * in any section (for example the Media Player section).
 */
export function isScheduledTaskDefinition(
	task: Pick<UnifiedTaskDefinition, 'intervalKey'>
): boolean {
	return task.intervalKey !== undefined;
}

/**
 * Get all scheduled tasks (convenience function)
 */
export function getScheduledTasks(): UnifiedTaskDefinition[] {
	return UNIFIED_TASK_DEFINITIONS.filter(isScheduledTaskDefinition);
}

/**
 * Get all maintenance tasks (convenience function)
 */
export function getMaintenanceTasks(): UnifiedTaskDefinition[] {
	return MAINTENANCE_TASKS;
}

/**
 * Get all media player tasks (convenience function)
 */
export function getPlayerTasks(): UnifiedTaskDefinition[] {
	return PLAYER_TASKS;
}

/**
 * Check if a task is a scheduled task
 */
export function isScheduledTask(taskId: string): boolean {
	const task = getUnifiedTaskById(taskId);
	return task !== undefined && isScheduledTaskDefinition(task);
}

/**
 * Check if a task's interval can be edited
 */
export function isIntervalEditable(taskId: string): boolean {
	const task = getUnifiedTaskById(taskId);
	return task?.intervalEditable === true;
}
