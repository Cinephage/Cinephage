import { grabReasonFromTaskType, taskTypesForGrabReason } from '#lib/types/grab-reason.js';
import { db } from '#lib/server/db/index.js';
import {
	downloadQueue,
	downloadHistory,
	monitoringHistory,
	taskHistory,
	movies,
	series,
	episodes,
	albums,
	artists,
	settings,
	blocklist,
	scoringProfiles
} from '#lib/server/db/schema.js';
import { and, desc, gte, inArray, eq, lte, lt, sql, count, or, min, isNull } from 'drizzle-orm';
import { upsertQueueTombstoneFromQueueItem } from '#lib/server/downloadClients/monitoring/QueueTombstoneService.js';
import { getDownloadClientManager } from '#lib/server/downloadClients/DownloadClientManager.js';
import { createChildLogger } from '#lib/logging/index.js';
import type { SQL } from 'drizzle-orm';
import {
	ActivityDeduplicationService,
	type ActiveQueueIndex
} from './ActivityDeduplicationService.js';
import { normalizeReleaseKey } from './dedup-utils.js';
import {
	buildFailedQueueIndex,
	findFailedQueueItemId,
	buildHistoryTimeline,
	buildBlocklistIndex,
	findBlocklistEntry,
	isBlocklistEntryActive,
	resolveMediaInfo,
	resolveMonitoringMediaInfo,
	type MediaMaps,
	type BlocklistEntryInfo,
	type SearchActivityItem,
	type SearchActivityStatus,
	type SearchItemDetail
} from './activity-transformers.js';
import {
	type UnifiedActivity,
	type ActivityEvent,
	type ActivityStatus,
	type ActivityFilters,
	type ActivitySortOptions,
	type ActivityScope,
	type ActivitySummary
} from '#lib/types/activity.js';
import type {
	DownloadQueueRecord,
	DownloadHistoryRecord,
	MonitoringHistoryRecord,
	MoveTaskRecord
} from './types';
import { projectQueueActivity } from './projectors';
import { parseMoveTaskId } from '#lib/server/library/MediaMoveService.js';
import {
	mapFilterStatusToQueueStatuses,
	mapFilterStatusToHistoryStatuses,
	mapMoveStatusesForScopeAndFilter,
	mapMoveTaskStatus
} from './status-mappers.js';
import {
	sortActivities,
	withoutStatusFilter,
	applyRequestedStatusFilter,
	applyFilters,
	buildActivitySummary,
	parseRetentionDays
} from './activity-filters.js';
import {
	DEFAULT_MAX_CONSECUTIVE_FAILURES,
	backoffCooldownHours
} from '#lib/server/monitoring/specifications/FailureCapSpecification.js';
import {
	isAutoSearchGloballyPaused,
	setAutoSearchGloballyPaused
} from '#lib/server/monitoring/global-search-pause.js';
import { getNextSearchTime } from '#lib/server/monitoring/specifications/SearchCooldownSpecification.js';
import { monitoringScheduler } from '#lib/server/monitoring/MonitoringScheduler.js';

const logger = createChildLogger({ module: 'ActivityService', logDomain: 'monitoring' });

interface PaginationOptions {
	limit: number;
	offset: number;
}

interface ActivityQueryResult {
	activities: UnifiedActivity[];
	total: number;
	hasMore: boolean;
	summary: ActivitySummary | null;
	failedCount: number;
}

export {
	DEFAULT_ACTIVITY_RETENTION_DAYS,
	MAX_ACTIVITY_RETENTION_DAYS
} from './activity-filters.js';

const ACTIVITY_RETENTION_SETTINGS_KEY = 'activity_history_retention_days';

/**
 * Queue statuses that make a row an active download. 'awaiting' is a
 * download that vanished from its client and is being recovered; the
 * activity stream already shows it as downloading, so the Active list and
 * the card counts have to include it too.
 */
const ACTIVE_QUEUE_STATUSES = [
	'downloading',
	'queued',
	'stalled',
	'awaiting',
	'completed',
	'postprocessing',
	'importing',
	'paused',
	'seeding',
	'seeding-imported'
] as const;

interface DeleteHistoryResult {
	deletedDownloadHistory: number;
	deletedMonitoringHistory: number;
	deletedTaskHistory: number;
	skippedQueue: number;
	skippedUnknown: number;
	skippedRetryableFailed: number;
	skippedRunningTasks: number;
}

interface PurgeHistoryResult {
	deletedDownloadHistory: number;
	deletedMonitoringHistory: number;
	deletedTaskHistory: number;
	totalDeleted: number;
	cutoff?: string;
}

/**
 * Service for managing and querying activity data
 * Consolidates download queue, history, and monitoring history into unified activities
 */
export class ActivityService {
	private static instance: ActivityService;
	private deduplicationService = new ActivityDeduplicationService();

	private constructor() {}

	static getInstance(): ActivityService {
		if (!ActivityService.instance) {
			ActivityService.instance = new ActivityService();
		}
		return ActivityService.instance;
	}

	/**
	 * Get unified activities with filtering and pagination.
	 *
	 * Filters are pushed down to SQL WHERE clauses where possible so the
	 * database does the heavy lifting rather than fetching everything into
	 * memory and filtering afterwards.
	 */
	async getActivities(
		filters: ActivityFilters = {},
		sort: ActivitySortOptions = { field: 'time', direction: 'desc' },
		pagination: PaginationOptions = { limit: 50, offset: 0 },
		scope: ActivityScope = 'all'
	): Promise<ActivityQueryResult> {
		const needsActive = scope === 'all' || scope === 'active';
		const needsHistory = scope === 'all' || scope === 'history';
		const summaryFilters = withoutStatusFilter(filters);

		// Check if any JS-only filters are active (search, resolution,
		// releaseGroup, isUpgrade, grabReason).  When they are, we cannot compute an
		// accurate total via SQL COUNT alone and must rely on the
		// post-transform filtered length instead.
		const hasJsOnlyFilters =
			!!filters.search ||
			!!filters.resolution ||
			!!filters.audioCodec ||
			!!filters.releaseGroup ||
			filters.isUpgrade !== undefined ||
			!!filters.grabReason;

		// Fetch data + SQL-level counts in parallel.
		// The counts use the same WHERE clauses as the data queries but skip
		// the LIMIT cap, giving an accurate total even when the result set is
		// larger than the fetch limit.
		const [
			activeDownloads,
			historyItems,
			monitoringItems,
			moveTasks,
			failedQueueItems,
			blocklistEntries,
			historyCount,
			monitoringCount,
			moveTaskCount,
			historyFailedCount
		] = await Promise.all([
			needsActive
				? this.fetchActiveDownloads(summaryFilters)
				: Promise.resolve([] as DownloadQueueRecord[]),
			needsHistory
				? this.fetchHistoryItems(filters)
				: Promise.resolve([] as DownloadHistoryRecord[]),
			needsHistory
				? this.fetchMonitoringItems(filters.includeNoResults, filters)
				: Promise.resolve([] as MonitoringHistoryRecord[]),
			// The Active tab's summary is built without the status filter, so it
			// needs every running move task, not only the ones the filter keeps.
			needsActive || needsHistory
				? this.fetchMoveTasks(scope, scope === 'active' ? summaryFilters : filters)
				: Promise.resolve([] as MoveTaskRecord[]),
			needsActive || needsHistory
				? this.fetchFailedQueueItems()
				: Promise.resolve(
						[] as Pick<DownloadQueueRecord, 'id' | 'downloadId' | 'title' | 'addedAt' | 'status'>[]
					),
			needsHistory ? this.fetchBlocklistEntries() : Promise.resolve([]),
			needsHistory && !hasJsOnlyFilters ? this.countHistoryItems(filters) : Promise.resolve(0),
			needsHistory && !hasJsOnlyFilters
				? this.countMonitoringItems(filters.includeNoResults, filters)
				: Promise.resolve(0),
			(needsActive || needsHistory) && !hasJsOnlyFilters
				? this.countMoveTasks(scope, filters)
				: Promise.resolve(0),
			this.countVisibleHistoryFailed()
		]);

		// Batch fetch all media info
		const mediaMaps = await this.fetchMediaMaps(activeDownloads, historyItems, monitoringItems);

		// Fetch linked monitoring history for queue items
		const monitoringByQueueId = needsActive
			? await this.fetchMonitoringForQueue(activeDownloads.map((d) => d.id))
			: new Map<string, MonitoringHistoryRecord[]>();

		const failedQueueIndex = buildFailedQueueIndex(failedQueueItems);
		const blocklistIndex = buildBlocklistIndex(blocklistEntries);

		const queueActivities = this.transformQueueItems(
			activeDownloads,
			mediaMaps,
			monitoringByQueueId
		);
		const rawHistoryActivities = this.transformHistoryItems(
			historyItems,
			mediaMaps,
			activeDownloads,
			failedQueueIndex,
			blocklistIndex
		);
		const historyActivities = needsHistory
			? this.deduplicationService.deduplicateHistoryActivities(rawHistoryActivities)
			: rawHistoryActivities;
		const historyDeduped = historyActivities.length < rawHistoryActivities.length;
		const monitoringActivities = this.transformMonitoringItems(monitoringItems, mediaMaps);
		const moveActivities = this.transformMoveTasks(moveTasks);
		const activities: UnifiedActivity[] = [
			...queueActivities,
			...historyActivities,
			...monitoringActivities,
			...moveActivities
		];

		let filtered = applyRequestedStatusFilter(applyFilters(activities, filters, scope), filters);
		if (scope === 'active') {
			filtered = this.deduplicationService.dedupeActiveActivities(filtered);
		}
		sortActivities(filtered, sort);

		let activeFilteredCount = 0;
		let summary: ActivitySummary | null = null;
		if (needsActive) {
			let activeUniverse = applyFilters(activities, summaryFilters, 'active');
			activeUniverse = this.deduplicationService.dedupeActiveActivities(activeUniverse);
			activeFilteredCount = applyRequestedStatusFilter(activeUniverse, filters).length;

			if (scope === 'active') {
				summary = buildActivitySummary(activeUniverse);
				summary.failedCount = historyFailedCount;
			}
		}

		const useFilteredLength = hasJsOnlyFilters || historyDeduped;
		const total =
			scope === 'active'
				? activeFilteredCount
				: scope === 'history'
					? useFilteredLength
						? filtered.length
						: historyCount + monitoringCount + moveTaskCount
					: useFilteredLength
						? filtered.length
						: activeFilteredCount + historyCount + monitoringCount + moveTaskCount;

		const paginated = filtered.slice(pagination.offset, pagination.offset + pagination.limit);

		// Derive hasMore from the data we actually fetched rather than the parallel
		// SQL COUNT. The two run concurrently and can diverge when the download
		// monitor writes failed/recovered records between them - COUNT can come back
		// higher than the fetch, producing hasMore=true with nothing left to load
		// and causing an infinite load-more loop on the client.
		//
		// Limitation: fetchHistoryItems caps at 500 rows. Once filtered.length hits
		// that cap, hasMore correctly signals true up to offset=450 (with limit=50)
		// but then becomes false at offset=500 even if the DB holds more records.
		// The old COUNT-based formula was worse here: it produced hasMore=true on
		// empty pages, causing a loop. The fetch-cap itself is the real fix needed
		// for datasets over 500 items.
		const hasMore = filtered.length > pagination.offset + pagination.limit;

		return {
			activities: paginated,
			total,
			hasMore,
			summary,
			failedCount: historyFailedCount
		};
	}

	/**
	 * Lightweight check: how many active queue items exist?
	 * Used by the page load to decide which tab to show without running the full pipeline.
	 */
	async getActiveCount(): Promise<number> {
		const [queueResult, runningMoves] = await Promise.all([
			db
				.select({ count: count() })
				.from(downloadQueue)
				.where(inArray(downloadQueue.status, [...ACTIVE_QUEUE_STATUSES]))
				.get(),
			this.countMoveTasks('active')
		]);
		return (queueResult?.count ?? 0) + runningMoves;
	}

	/**
	 * Card stats for the queue tiles and the Active tab badge.
	 *
	 * Counts the same rows the Active list shows: every queue row in
	 * ACTIVE_QUEUE_STATUSES plus running media-move tasks (shown as
	 * downloading). TOTAL is always DOWNLOADING + SEEDING + PAUSED; rows that
	 * are importing count as downloading, since there is no Importing tile.
	 * FAILED is the number of failed rows the History tab lists.
	 */
	async getQueueCardStats(): Promise<{
		totalCount: number;
		downloadingCount: number;
		seedingCount: number;
		pausedCount: number;
		failedCount: number;
	}> {
		const [queueStats, runningMoves, failedCount] = await Promise.all([
			db
				.select({ status: downloadQueue.status, count: count() })
				.from(downloadQueue)
				.where(inArray(downloadQueue.status, [...ACTIVE_QUEUE_STATUSES]))
				.groupBy(downloadQueue.status),
			this.countMoveTasks('active'),
			this.countVisibleHistoryFailed()
		]);

		let downloadingCount = runningMoves;
		let seedingCount = 0;
		let pausedCount = 0;
		for (const row of queueStats) {
			if (row.status === 'seeding' || row.status === 'seeding-imported') {
				seedingCount += row.count;
			} else if (row.status === 'paused') {
				pausedCount += row.count;
			} else {
				downloadingCount += row.count;
			}
		}
		const totalCount = downloadingCount + seedingCount + pausedCount;

		return { totalCount, downloadingCount, seedingCount, pausedCount, failedCount };
	}

	async getRetentionDays(): Promise<number> {
		const row = await db
			.select({ value: settings.value })
			.from(settings)
			.where(eq(settings.key, ACTIVITY_RETENTION_SETTINGS_KEY))
			.get();
		return parseRetentionDays(row?.value);
	}

	async setRetentionDays(days: number): Promise<number> {
		const normalized = parseRetentionDays(days);
		await db
			.insert(settings)
			.values({
				key: ACTIVITY_RETENTION_SETTINGS_KEY,
				value: String(normalized)
			})
			.onConflictDoUpdate({
				target: settings.key,
				set: { value: String(normalized) }
			});
		return normalized;
	}

	async deleteHistoryActivities(activityIds: string[]): Promise<DeleteHistoryResult> {
		const historyIds = new Set<string>();
		const monitoringIds = new Set<string>();
		const taskIds = new Set<string>();
		let skippedQueue = 0;
		let skippedUnknown = 0;

		for (const rawId of activityIds) {
			const id = rawId.trim();
			if (!id) {
				continue;
			}

			if (id.startsWith('history-')) {
				const historyId = id.slice('history-'.length).trim();
				if (historyId) {
					historyIds.add(historyId);
				}
				continue;
			}

			if (id.startsWith('monitoring-')) {
				const monitoringId = id.slice('monitoring-'.length).trim();
				if (monitoringId) {
					monitoringIds.add(monitoringId);
				}
				continue;
			}

			if (id.startsWith('queue-')) {
				skippedQueue += 1;
				continue;
			}

			if (id.startsWith('task-')) {
				const taskId = id.slice('task-'.length).trim();
				if (taskId) {
					taskIds.add(taskId);
				}
				continue;
			}

			skippedUnknown += 1;
		}

		const historyIdList = Array.from(historyIds);
		const monitoringIdList = Array.from(monitoringIds);
		const taskIdList = Array.from(taskIds);
		let eligibleHistoryIdList = historyIdList;
		let eligibleTaskIdList = taskIdList;
		const skippedRetryableFailed = 0;
		let skippedRunningTasks = 0;

		// Collect downloadIds from failed history rows being deleted so we can cascade to queue
		const failedHistoryDownloadIds = new Set<string>();

		if (historyIdList.length > 0) {
			// Fetch initial rows to find their dedup group (media link + normalized title)
			// Also fetch status and downloadId for failed rows so we can cascade-clean queue items
			const initialRows = await db
				.select({
					id: downloadHistory.id,
					title: downloadHistory.title,
					movieId: downloadHistory.movieId,
					seriesId: downloadHistory.seriesId,
					mediaItemId: downloadHistory.mediaItemId,
					status: downloadHistory.status,
					downloadId: downloadHistory.downloadId,
					grabbedAt: downloadHistory.grabbedAt
				})
				.from(downloadHistory)
				.where(inArray(downloadHistory.id, historyIdList))
				.all();

			// Collect downloadIds of failed rows for cascade cleanup
			for (const row of initialRows) {
				if (row.status === 'failed' && row.downloadId) {
					failedHistoryDownloadIds.add(row.downloadId);
				}
			}

			// Expand historyIds to include all sibling rows in the same dedup group so
			// deleting a deduplicated entry removes all underlying DB rows at once
			const movieIdTargets = [
				...new Set(initialRows.filter((r) => r.movieId).map((r) => r.movieId!))
			];
			const seriesIdTargets = [
				...new Set(initialRows.filter((r) => r.seriesId).map((r) => r.seriesId!))
			];
			const mediaItemIdTargets = [
				...new Set(initialRows.filter((r) => r.mediaItemId).map((r) => r.mediaItemId!))
			];
			// Rows without a link, such as those of removed media, are grouped by their
			// title alone
			const isUnlinked = (r: {
				movieId: string | null;
				seriesId: string | null;
				mediaItemId: string | null;
			}) => !r.movieId && !r.seriesId && !r.mediaItemId;

			const siblingConditions = [
				...(movieIdTargets.length > 0 ? [inArray(downloadHistory.movieId, movieIdTargets)] : []),
				...(seriesIdTargets.length > 0 ? [inArray(downloadHistory.seriesId, seriesIdTargets)] : []),
				...(mediaItemIdTargets.length > 0
					? [inArray(downloadHistory.mediaItemId, mediaItemIdTargets)]
					: []),
				...(initialRows.some(isUnlinked)
					? [
							and(
								isNull(downloadHistory.movieId),
								isNull(downloadHistory.seriesId),
								isNull(downloadHistory.mediaItemId)
							)
						]
					: [])
			];

			if (siblingConditions.length > 0) {
				const candidates = await db
					.select({
						id: downloadHistory.id,
						title: downloadHistory.title,
						movieId: downloadHistory.movieId,
						seriesId: downloadHistory.seriesId,
						mediaItemId: downloadHistory.mediaItemId,
						status: downloadHistory.status,
						downloadId: downloadHistory.downloadId
					})
					.from(downloadHistory)
					.where(or(...siblingConditions))
					.all();

				for (const target of initialRows) {
					const targetNormKey = normalizeReleaseKey(target.title);
					for (const candidate of candidates) {
						if (historyIds.has(candidate.id)) continue;
						// The list groups by status too: a failed and an imported try of one
						// release are two entries, and only the chosen one is to go.
						if (candidate.status !== target.status) continue;
						if (normalizeReleaseKey(candidate.title) !== targetNormKey) continue;
						const sameGroup =
							(target.movieId && candidate.movieId === target.movieId) ||
							(target.seriesId && candidate.seriesId === target.seriesId) ||
							(target.mediaItemId && candidate.mediaItemId === target.mediaItemId) ||
							(isUnlinked(target) && isUnlinked(candidate));
						if (sameGroup) {
							historyIds.add(candidate.id);
							if (candidate.status === 'failed' && candidate.downloadId) {
								failedHistoryDownloadIds.add(candidate.downloadId);
							}
						}
					}
				}
			}

			eligibleHistoryIdList = Array.from(historyIds);
		}

		if (taskIdList.length > 0) {
			const requestedTaskRows = await db
				.select({
					id: taskHistory.id,
					taskId: taskHistory.taskId,
					status: taskHistory.status
				})
				.from(taskHistory)
				.where(inArray(taskHistory.id, taskIdList))
				.all();

			const protectedTaskIds = new Set<string>();
			for (const row of requestedTaskRows) {
				// Only media-move task history is represented in Activity rows.
				// Also do not allow deleting running task rows.
				if (!row.taskId.startsWith('media-move:')) {
					protectedTaskIds.add(row.id);
					continue;
				}
				if (row.status === 'running') {
					protectedTaskIds.add(row.id);
					skippedRunningTasks += 1;
				}
			}

			eligibleTaskIdList = taskIdList.filter((id) => !protectedTaskIds.has(id));
		}

		const { deletedDownloadHistory, deletedMonitoringHistory, deletedTaskHistory } =
			await db.transaction((tx) => {
				const deletedDownloadHistory =
					eligibleHistoryIdList.length > 0
						? tx
								.delete(downloadHistory)
								.where(inArray(downloadHistory.id, eligibleHistoryIdList))
								.run().changes
						: 0;

				const deletedMonitoringHistory =
					monitoringIdList.length > 0
						? tx
								.delete(monitoringHistory)
								.where(inArray(monitoringHistory.id, monitoringIdList))
								.run().changes
						: 0;

				const deletedTaskHistory =
					eligibleTaskIdList.length > 0
						? tx
								.delete(taskHistory)
								.where(
									and(
										inArray(taskHistory.id, eligibleTaskIdList),
										sql`${taskHistory.taskId} LIKE 'media-move:%'`,
										inArray(taskHistory.status, ['completed', 'failed', 'cancelled'])
									)
								)
								.run().changes
						: 0;

				return { deletedDownloadHistory, deletedMonitoringHistory, deletedTaskHistory };
			});

		// Cascade: clean up failed queue items linked to the deleted history rows
		if (failedHistoryDownloadIds.size > 0) {
			const linkedQueueItems = await db
				.select()
				.from(downloadQueue)
				.where(
					and(
						eq(downloadQueue.status, 'failed'),
						inArray(downloadQueue.downloadId, Array.from(failedHistoryDownloadIds))
					)
				)
				.all();

			for (const item of linkedQueueItems) {
				try {
					await upsertQueueTombstoneFromQueueItem(item, 'local_remove_without_client_delete');
					await db.delete(downloadQueue).where(eq(downloadQueue.id, item.id));
				} catch (_err) {
					// Best-effort; failures here shouldn't abort the history delete
				}
			}
		}

		return {
			deletedDownloadHistory,
			deletedMonitoringHistory,
			deletedTaskHistory,
			skippedQueue,
			skippedUnknown,
			skippedRetryableFailed,
			skippedRunningTasks
		};
	}

	async purgeHistoryOlderThan(
		retentionDays: number,
		options: { removeFromClient?: boolean } = {}
	): Promise<PurgeHistoryResult> {
		const normalizedRetentionDays = parseRetentionDays(retentionDays);
		const cutoffDate = new Date();
		cutoffDate.setDate(cutoffDate.getDate() - normalizedRetentionDays);
		const cutoffIso = cutoffDate.toISOString();

		// Fetch failed queue items that are old enough to be purged
		const failedQueueItems = await db
			.select()
			.from(downloadQueue)
			.where(and(eq(downloadQueue.status, 'failed'), lt(downloadQueue.addedAt, cutoffIso)))
			.all();

		const { deletedDownloadHistory, deletedMonitoringHistory, deletedTaskHistory } =
			await db.transaction((tx) => {
				const deletedDownloadHistory = tx
					.delete(downloadHistory)
					.where(lt(downloadHistory.createdAt, cutoffIso))
					.run().changes;
				const deletedMonitoringHistory = tx
					.delete(monitoringHistory)
					.where(lt(monitoringHistory.executedAt, cutoffIso))
					.run().changes;

				const deletedTaskHistory = tx
					.delete(taskHistory)
					.where(
						and(
							sql`${taskHistory.taskId} LIKE 'media-move:%'`,
							inArray(taskHistory.status, ['completed', 'failed', 'cancelled']),
							lt(taskHistory.startedAt, cutoffIso)
						)
					)
					.run().changes;

				return { deletedDownloadHistory, deletedMonitoringHistory, deletedTaskHistory };
			});

		// Clean up old failed queue items so they can't resurface on the next client sync
		for (const item of failedQueueItems) {
			try {
				if (options.removeFromClient && item.downloadClientId) {
					const isTorrent = item.protocol === 'torrent';
					const clientDownloadId = isTorrent
						? item.infoHash || item.downloadId
						: item.downloadId || item.infoHash;
					if (clientDownloadId) {
						const clientInstance = await getDownloadClientManager().getClientInstance(
							item.downloadClientId
						);
						if (clientInstance) {
							try {
								await clientInstance.removeDownload(clientDownloadId, false);
							} catch (removeErr) {
								logger.warn(
									{
										queueId: item.id,
										title: item.title,
										error: removeErr instanceof Error ? removeErr.message : String(removeErr)
									},
									'Failed to remove from download client during purge; continuing with local removal'
								);
							}
						}
					}
				}
				await upsertQueueTombstoneFromQueueItem(item, 'local_remove_without_client_delete');
				await db.delete(downloadQueue).where(eq(downloadQueue.id, item.id));
			} catch (_err) {
				// Best-effort; failures here shouldn't abort the purge
			}
		}

		return {
			deletedDownloadHistory,
			deletedMonitoringHistory,
			deletedTaskHistory,
			totalDeleted: deletedDownloadHistory + deletedMonitoringHistory + deletedTaskHistory,
			cutoff: cutoffIso
		};
	}

	async purgeAllHistory(options: { removeFromClient?: boolean } = {}): Promise<PurgeHistoryResult> {
		// Fetch failed queue items before purging so we can tombstone and delete them
		const failedQueueItems = await db
			.select()
			.from(downloadQueue)
			.where(eq(downloadQueue.status, 'failed'))
			.all();

		const { deletedDownloadHistory, deletedMonitoringHistory, deletedTaskHistory } =
			await db.transaction((tx) => {
				const deletedDownloadHistory = tx.delete(downloadHistory).run().changes;
				const deletedMonitoringHistory = tx.delete(monitoringHistory).run().changes;

				const deletedTaskHistory = tx
					.delete(taskHistory)
					.where(
						and(
							sql`${taskHistory.taskId} LIKE 'media-move:%'`,
							inArray(taskHistory.status, ['completed', 'failed', 'cancelled'])
						)
					)
					.run().changes;

				return { deletedDownloadHistory, deletedMonitoringHistory, deletedTaskHistory };
			});

		// Clean up failed queue items so they can't resurface on the next client sync
		for (const item of failedQueueItems) {
			try {
				if (options.removeFromClient && item.downloadClientId) {
					const isTorrent = item.protocol === 'torrent';
					const clientDownloadId = isTorrent
						? item.infoHash || item.downloadId
						: item.downloadId || item.infoHash;
					if (clientDownloadId) {
						const clientInstance = await getDownloadClientManager().getClientInstance(
							item.downloadClientId
						);
						if (clientInstance) {
							try {
								await clientInstance.removeDownload(clientDownloadId, false);
							} catch (removeErr) {
								logger.warn(
									{
										queueId: item.id,
										title: item.title,
										error: removeErr instanceof Error ? removeErr.message : String(removeErr)
									},
									'Failed to remove from download client during purge; continuing with local removal'
								);
							}
						}
					}
				}
				await upsertQueueTombstoneFromQueueItem(item, 'local_remove_without_client_delete');
				await db.delete(downloadQueue).where(eq(downloadQueue.id, item.id));
			} catch (_err) {
				// Best-effort; failures here shouldn't abort the purge
			}
		}

		return {
			deletedDownloadHistory,
			deletedMonitoringHistory,
			deletedTaskHistory,
			totalDeleted: deletedDownloadHistory + deletedMonitoringHistory + deletedTaskHistory
		};
	}

	/**
	 * Transform a single queue item to unified activity
	 */
	transformQueueItem(
		download: DownloadQueueRecord,
		mediaMaps: MediaMaps,
		linkedMonitoring: MonitoringHistoryRecord[] = []
	): UnifiedActivity {
		const mediaInfo = resolveMediaInfo(download, mediaMaps);

		return projectQueueActivity(download, mediaInfo, linkedMonitoring);
	}

	/**
	 * Transform a single history item to unified activity
	 */
	transformHistoryItem(
		history: DownloadHistoryRecord,
		mediaMaps: MediaMaps,
		activeDownloads: DownloadQueueRecord[] = [],
		failedQueueIndex?: Map<string, string>,
		blocklistIndex?: Map<string, BlocklistEntryInfo>
	): UnifiedActivity | null {
		// Skip if this release is already represented by an active queue row.
		// This avoids duplicate active entries when a failed history record is retried.
		const index = this.deduplicationService.buildActiveQueueIndex(activeDownloads);
		if (this.deduplicationService.isHistoryRepresentedByActiveQueueIndexed(history, index)) {
			return null;
		}

		const blocklistEntry = findBlocklistEntry(history, blocklistIndex);
		const timeline = buildHistoryTimeline(history, blocklistEntry);
		const mediaInfo = resolveMediaInfo(history, mediaMaps);
		const queueItemId =
			history.status === 'failed' ? findFailedQueueItemId(history, failedQueueIndex) : undefined;

		return {
			id: `history-${history.id}`,
			activitySource: 'download_history' as const,
			mediaType: mediaInfo.mediaType,
			mediaId: mediaInfo.mediaId,
			mediaTitle: mediaInfo.mediaTitle,
			mediaYear: mediaInfo.mediaYear,
			seriesId: mediaInfo.seriesId,
			seriesTitle: mediaInfo.seriesTitle,
			seasonNumber: mediaInfo.seasonNumber,
			episodeNumber: mediaInfo.episodeNumber,
			artistId: mediaInfo.artistId,
			artistName: mediaInfo.artistName,
			episodeIds: history.episodeIds ?? undefined,
			releaseTitle: history.title,
			quality: history.quality ?? null,
			releaseGroup: history.releaseGroup ?? null,
			size: history.size ?? null,
			indexerId: history.indexerId ?? null,
			indexerName: history.indexerName ?? null,
			protocol: (history.protocol as 'torrent' | 'usenet' | 'streaming') ?? null,
			downloadClientId: history.downloadClientId ?? null,
			downloadClientName: history.downloadClientName ?? null,
			status: history.status as ActivityStatus,
			statusReason: history.statusReason ?? undefined,
			isUpgrade: history.isUpgrade ?? false,
			grabReason: history.grabReason ?? null,
			timeline,
			startedAt:
				history.createdAt ||
				history.importedAt ||
				history.completedAt ||
				history.grabbedAt ||
				new Date().toISOString(),
			completedAt: history.importedAt || history.completedAt || null,
			queueItemId,
			downloadHistoryId: history.id,
			importedPath: history.importedPath ?? undefined,
			transferMode: (history.transferMode as UnifiedActivity['transferMode']) ?? undefined,
			isBlocklisted: blocklistEntry ? isBlocklistEntryActive(blocklistEntry) : false
		};
	}

	/**
	 * Transform a single monitoring item to unified activity
	 */
	transformMonitoringItem(
		mon: MonitoringHistoryRecord,
		mediaMaps: MediaMaps,
		processedKeys?: Set<string>
	): UnifiedActivity | null {
		const executedAt = mon.executedAt;
		if (!executedAt) return null;

		// Deduplication key
		const mediaKey = mon.movieId
			? `movie-${mon.movieId}-${executedAt.slice(0, 10)}`
			: `episode-${mon.episodeId || mon.seriesId}-${executedAt.slice(0, 10)}`;

		if (processedKeys?.has(mediaKey)) return null;
		processedKeys?.add(mediaKey);

		const mediaInfo = resolveMonitoringMediaInfo(mon, mediaMaps);

		const timeline: ActivityEvent[] = [
			{
				type: 'searched',
				timestamp: executedAt,
				details: mon.errorMessage || (mon.status === 'no_results' ? 'No results found' : undefined)
			}
		];

		return {
			id: `monitoring-${mon.id}`,
			activitySource: 'monitoring',
			taskType: mon.taskType ?? undefined,
			mediaType: mediaInfo.mediaType,
			mediaId: mediaInfo.mediaId,
			mediaTitle: mediaInfo.mediaTitle,
			mediaYear: mediaInfo.mediaYear,
			seriesId: mediaInfo.seriesId,
			seriesTitle: mediaInfo.seriesTitle,
			seasonNumber: mediaInfo.seasonNumber,
			episodeNumber: mediaInfo.episodeNumber,
			artistId: mediaInfo.artistId,
			artistName: mediaInfo.artistName,
			releaseTitle: null,
			quality: null,
			releaseGroup: null,
			size: null,
			indexerId: null,
			indexerName: null,
			protocol: null,
			status: mon.status === 'error' ? 'search_error' : 'no_results',
			statusReason: mon.errorMessage ?? undefined,
			isUpgrade: mon.isUpgrade ?? false,
			grabReason: grabReasonFromTaskType(mon.taskType),
			oldScore: mon.oldScore ?? undefined,
			newScore: mon.newScore ?? undefined,
			timeline,
			startedAt: executedAt,
			completedAt: executedAt,
			monitoringHistoryId: mon.id
		};
	}

	// Private helper methods

	private async fetchActiveDownloads(
		filters: ActivityFilters = {}
	): Promise<DownloadQueueRecord[]> {
		const baseStatuses: readonly string[] = ACTIVE_QUEUE_STATUSES;

		// Apply status filter at SQL level when possible
		let statusFilter: string[] = [...baseStatuses];
		if (filters.status && filters.status !== 'all') {
			const mapped = mapFilterStatusToQueueStatuses(filters.status);
			if (mapped) {
				statusFilter = mapped.filter((s) => baseStatuses.includes(s));
				// If no overlap (e.g. filtering for 'success' on active tab), return empty
				if (statusFilter.length === 0) return [];
			}
		}

		const conditions: SQL[] = [inArray(downloadQueue.status, statusFilter)];

		// Protocol filter
		if (filters.protocol && filters.protocol !== 'all') {
			conditions.push(eq(downloadQueue.protocol, filters.protocol));
		}

		// Download client filter
		if (filters.downloadClientId) {
			conditions.push(eq(downloadQueue.downloadClientId, filters.downloadClientId));
		}

		// Indexer filter (by name)
		if (filters.indexer) {
			conditions.push(sql`LOWER(${downloadQueue.indexerName}) = LOWER(${filters.indexer})`);
		}

		// Media type filter
		if (filters.mediaType === 'movie') {
			conditions.push(sql`${downloadQueue.movieId} IS NOT NULL`);
		} else if (filters.mediaType === 'tv') {
			conditions.push(sql`${downloadQueue.seriesId} IS NOT NULL`);
		} else if (filters.mediaType === 'music') {
			conditions.push(sql`${downloadQueue.mediaItemId} IS NOT NULL`);
		}

		// Date filters (use addedAt for queue items)
		if (filters.startDate) {
			conditions.push(gte(downloadQueue.addedAt, filters.startDate));
		}
		if (filters.endDate) {
			const endDateEnd = filters.endDate + 'T23:59:59.999Z';
			conditions.push(lte(downloadQueue.addedAt, endDateEnd));
		}

		return db
			.select({
				id: downloadQueue.id,
				downloadClientId: downloadQueue.downloadClientId,
				downloadId: downloadQueue.downloadId,
				title: downloadQueue.title,
				indexerId: downloadQueue.indexerId,
				indexerName: downloadQueue.indexerName,
				protocol: downloadQueue.protocol,
				mediaItemId: downloadQueue.mediaItemId,
				movieId: downloadQueue.movieId,
				seriesId: downloadQueue.seriesId,
				episodeIds: downloadQueue.episodeIds,
				seasonNumber: downloadQueue.seasonNumber,
				status: downloadQueue.status,
				progress: downloadQueue.progress,
				size: downloadQueue.size,
				quality: downloadQueue.quality,
				releaseGroup: downloadQueue.releaseGroup,
				addedAt: downloadQueue.addedAt,
				startedAt: downloadQueue.startedAt,
				completedAt: downloadQueue.completedAt,
				importedAt: downloadQueue.importedAt,
				errorMessage: downloadQueue.errorMessage,
				lastAttemptAt: downloadQueue.lastAttemptAt,
				isUpgrade: downloadQueue.isUpgrade,
				grabReason: downloadQueue.grabReason,
				swarmHealth: downloadQueue.swarmHealth
			})
			.from(downloadQueue)
			.where(and(...conditions))
			.orderBy(desc(downloadQueue.addedAt))
			.all() as DownloadQueueRecord[];
	}

	private async fetchFailedQueueItems(): Promise<
		Pick<DownloadQueueRecord, 'id' | 'downloadId' | 'title' | 'addedAt' | 'status'>[]
	> {
		return db
			.select({
				id: downloadQueue.id,
				downloadId: downloadQueue.downloadId,
				title: downloadQueue.title,
				addedAt: downloadQueue.addedAt,
				status: downloadQueue.status
			})
			.from(downloadQueue)
			.where(eq(downloadQueue.status, 'failed'))
			.all();
	}

	/**
	 * Lets Activity entries show whether their release is currently
	 * blocklisted, and when - without a per-item query.
	 */
	private async fetchBlocklistEntries(): Promise<
		{
			title: string;
			movieId: string | null;
			seriesId: string | null;
			createdAt: string | null;
			reason: string;
			expiresAt: string | null;
		}[]
	> {
		return db
			.select({
				title: blocklist.title,
				movieId: blocklist.movieId,
				seriesId: blocklist.seriesId,
				createdAt: blocklist.createdAt,
				reason: blocklist.reason,
				expiresAt: blocklist.expiresAt
			})
			.from(blocklist)
			.all();
	}

	private async fetchHistoryItems(
		filters: ActivityFilters = {},
		fetchLimit: number | null = 500
	): Promise<DownloadHistoryRecord[]> {
		const conditions: SQL[] = [];

		// Status filter at SQL level
		if (filters.status && filters.status !== 'all') {
			const mapped = mapFilterStatusToHistoryStatuses(filters.status);
			if (mapped) {
				if (mapped.length === 0) return [];
				conditions.push(inArray(downloadHistory.status, mapped));
			}
		}

		// Protocol filter
		if (filters.protocol && filters.protocol !== 'all') {
			conditions.push(eq(downloadHistory.protocol, filters.protocol));
		}

		// Download client filter
		if (filters.downloadClientId) {
			conditions.push(eq(downloadHistory.downloadClientId, filters.downloadClientId));
		}

		// Indexer filter (by name)
		if (filters.indexer) {
			conditions.push(sql`LOWER(${downloadHistory.indexerName}) = LOWER(${filters.indexer})`);
		}

		// Media type filter
		if (filters.mediaType === 'movie') {
			conditions.push(sql`${downloadHistory.movieId} IS NOT NULL`);
		} else if (filters.mediaType === 'tv') {
			conditions.push(sql`${downloadHistory.seriesId} IS NOT NULL`);
		} else if (filters.mediaType === 'music') {
			conditions.push(sql`${downloadHistory.mediaItemId} IS NOT NULL`);
		}

		// In SQL as well as in applyFilters, so the row cap applies to matches only
		if (filters.grabReason) {
			conditions.push(eq(downloadHistory.grabReason, filters.grabReason));
		}

		// Date filters
		if (filters.startDate) {
			conditions.push(gte(downloadHistory.createdAt, filters.startDate));
		}
		if (filters.endDate) {
			const endDateEnd = filters.endDate + 'T23:59:59.999Z';
			conditions.push(lte(downloadHistory.createdAt, endDateEnd));
		}

		// The list fetches up to 500 rows (raised from 200) -- SQL filters keep
		// this manageable. Counting passes null: SQLite reads LIMIT -1 as "no limit".
		const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

		return db
			.select({
				id: downloadHistory.id,
				downloadClientId: downloadHistory.downloadClientId,
				downloadClientName: downloadHistory.downloadClientName,
				downloadId: downloadHistory.downloadId,
				title: downloadHistory.title,
				indexerId: downloadHistory.indexerId,
				indexerName: downloadHistory.indexerName,
				protocol: downloadHistory.protocol,
				mediaItemId: downloadHistory.mediaItemId,
				movieId: downloadHistory.movieId,
				seriesId: downloadHistory.seriesId,
				episodeIds: downloadHistory.episodeIds,
				seasonNumber: downloadHistory.seasonNumber,
				status: downloadHistory.status,
				statusReason: downloadHistory.statusReason,
				size: downloadHistory.size,
				quality: downloadHistory.quality,
				releaseGroup: downloadHistory.releaseGroup,
				importedPath: downloadHistory.importedPath,
				transferMode: downloadHistory.transferMode,
				isUpgrade: downloadHistory.isUpgrade,
				grabReason: downloadHistory.grabReason,
				grabbedAt: downloadHistory.grabbedAt,
				completedAt: downloadHistory.completedAt,
				importedAt: downloadHistory.importedAt,
				createdAt: downloadHistory.createdAt
			})
			.from(downloadHistory)
			.where(whereClause)
			.orderBy(desc(downloadHistory.createdAt))
			.limit(fetchLimit ?? -1)
			.all() as DownloadHistoryRecord[];
	}

	/**
	 * Number of failed rows the History tab lists for the "failed" filter:
	 * failed download_history rows after the same duplicate folding the list
	 * applies, plus failed media-move tasks. A raw COUNT over download_history
	 * would also count the duplicates the list hides.
	 */
	private async countVisibleHistoryFailed(): Promise<number> {
		const failedFilter: ActivityFilters = { status: 'failed' };
		const [failedHistory, failedMoves] = await Promise.all([
			this.fetchHistoryItems(failedFilter, null),
			this.countMoveTasks('history', failedFilter)
		]);
		if (failedHistory.length === 0) return failedMoves;

		const mediaMaps = await this.fetchMediaMaps([], failedHistory, []);
		const visible = this.deduplicationService.deduplicateHistoryActivities(
			this.transformHistoryItems(failedHistory, mediaMaps, [])
		);
		return visible.length + failedMoves;
	}

	/**
	 * Count history items matching SQL-level filters (no LIMIT cap).
	 * Uses the same WHERE conditions as fetchHistoryItems so the total is
	 * accurate even when the data fetch is capped.
	 */
	private async countHistoryItems(filters: ActivityFilters = {}): Promise<number> {
		const conditions: SQL[] = [];

		if (filters.status && filters.status !== 'all') {
			const mapped = mapFilterStatusToHistoryStatuses(filters.status);
			if (mapped) {
				if (mapped.length === 0) return 0;
				conditions.push(inArray(downloadHistory.status, mapped));
			}
		}
		if (filters.protocol && filters.protocol !== 'all') {
			conditions.push(eq(downloadHistory.protocol, filters.protocol));
		}
		if (filters.downloadClientId) {
			conditions.push(eq(downloadHistory.downloadClientId, filters.downloadClientId));
		}
		if (filters.indexer) {
			conditions.push(sql`LOWER(${downloadHistory.indexerName}) = LOWER(${filters.indexer})`);
		}
		if (filters.mediaType === 'movie') {
			conditions.push(sql`${downloadHistory.movieId} IS NOT NULL`);
		} else if (filters.mediaType === 'tv') {
			conditions.push(sql`${downloadHistory.seriesId} IS NOT NULL`);
		} else if (filters.mediaType === 'music') {
			conditions.push(sql`${downloadHistory.mediaItemId} IS NOT NULL`);
		}
		if (filters.startDate) {
			conditions.push(gte(downloadHistory.createdAt, filters.startDate));
		}
		if (filters.endDate) {
			const endDateEnd = filters.endDate + 'T23:59:59.999Z';
			conditions.push(lte(downloadHistory.createdAt, endDateEnd));
		}

		const whereClause = conditions.length > 0 ? and(...conditions) : undefined;
		const result = await db
			.select({ count: count() })
			.from(downloadHistory)
			.where(whereClause)
			.get();
		return result?.count ?? 0;
	}

	private async fetchMonitoringItems(
		includeNoResults?: boolean,
		filters: ActivityFilters = {}
	): Promise<MonitoringHistoryRecord[]> {
		// Build status filter based on includeNoResults flag
		// By default (undefined/false), exclude 'no_results' to reduce noise
		const baseStatuses = includeNoResults
			? ['no_results', 'error', 'skipped']
			: ['error', 'skipped'];

		// If user is filtering by a specific status, narrow monitoring statuses accordingly
		let monitoringStatuses = baseStatuses;
		if (filters.status && filters.status !== 'all') {
			if (filters.status === 'failed' || filters.status === 'search_error') {
				monitoringStatuses = baseStatuses.filter((s) => s === 'error');
			} else if (filters.status === 'no_results') {
				monitoringStatuses = baseStatuses.filter((s) => s === 'no_results');
				if (monitoringStatuses.length === 0) return [];
			} else if (
				filters.status === 'success' ||
				filters.status === 'downloading' ||
				filters.status === 'seeding' ||
				filters.status === 'paused' ||
				filters.status === 'removed' ||
				filters.status === 'rejected'
			) {
				// Monitoring items never have these statuses
				return [];
			}
		}

		const conditions: SQL[] = [inArray(monitoringHistory.status, monitoringStatuses)];

		// Exclude subtitle search noise in SQL (previously done in JS post-query)
		conditions.push(
			sql`NOT (${monitoringHistory.taskType} = 'missingSubtitles' AND ${monitoringHistory.status} = 'no_results')`
		);

		// Media type filter
		if (filters.mediaType === 'movie') {
			conditions.push(sql`${monitoringHistory.movieId} IS NOT NULL`);
		} else if (filters.mediaType === 'tv') {
			conditions.push(sql`${monitoringHistory.seriesId} IS NOT NULL`);
		} else if (filters.mediaType === 'music') {
			conditions.push(sql`${monitoringHistory.mediaItemId} IS NOT NULL`);
		}

		if (filters.grabReason) {
			conditions.push(
				inArray(monitoringHistory.taskType, taskTypesForGrabReason(filters.grabReason))
			);
		}

		// Date filters
		if (filters.startDate) {
			conditions.push(gte(monitoringHistory.executedAt, filters.startDate));
		}
		if (filters.endDate) {
			const endDateEnd = filters.endDate + 'T23:59:59.999Z';
			conditions.push(lte(monitoringHistory.executedAt, endDateEnd));
		}

		// Fetch up to 300 rows (raised from 100) -- SQL filters keep this manageable
		const fetchLimit = 300;

		const items = (await db
			.select({
				id: monitoringHistory.id,
				taskType: monitoringHistory.taskType,
				movieId: monitoringHistory.movieId,
				seriesId: monitoringHistory.seriesId,
				seasonNumber: monitoringHistory.seasonNumber,
				episodeId: monitoringHistory.episodeId,
				mediaItemId: monitoringHistory.mediaItemId,
				status: monitoringHistory.status,
				releasesFound: monitoringHistory.releasesFound,
				releaseGrabbed: monitoringHistory.releaseGrabbed,
				queueItemId: monitoringHistory.queueItemId,
				isUpgrade: monitoringHistory.isUpgrade,
				oldScore: monitoringHistory.oldScore,
				newScore: monitoringHistory.newScore,
				indexerName: monitoringHistory.indexerName,
				indexersQueried: monitoringHistory.indexersQueried,
				executedAt: monitoringHistory.executedAt,
				errorMessage: monitoringHistory.errorMessage
			})
			.from(monitoringHistory)
			.where(and(...conditions))
			.orderBy(desc(monitoringHistory.executedAt))
			.limit(fetchLimit)
			.all()) as MonitoringHistoryRecord[];

		return items;
	}

	/**
	 * Read-only recency feed of search attempts (all statuses, not just
	 * failures - fetchMonitoringItems deliberately excludes found/grabbed).
	 * Backs the Activity page's "Searches" tab, so a retry loop like issue
	 * #658's incident (69 distinct failed releases for one episode) would be
	 * visible well before it needed that many attempts to become obvious.
	 *
	 * Collapsed to one row per item (movie / episode / season-pack), showing
	 * only its most recent attempt - without this, an item searched
	 * repeatedly (e.g. several manual re-searches of the same episode) would
	 * fill the list with one row per attempt and look like duplicated/stuck
	 * data rather than a single item's history. The full attempt history is
	 * still available per item via fetchSearchItemDetail's timeline (the
	 * row's expand panel), this just controls what the flat list shows.
	 *
	 * Pagination/search/sort are applied in-process after media titles are
	 * resolved (monitoringHistory itself has no title column - it's joined in
	 * via movies/series), not as a second SQL round-trip. Bounded by
	 * MAX_SCAN below, which comfortably covers realistic monitoring-history
	 * volume for this kind of feed.
	 */
	async fetchSearchActivity(
		params: Pick<ActivityFilters, 'mediaType' | 'startDate' | 'endDate' | 'search'> & {
			status?: SearchActivityStatus | 'all';
			pausedOnly?: boolean;
			sort?: 'media' | 'status' | 'releasesFound' | 'failures' | 'time';
			order?: 'asc' | 'desc';
			page?: number;
			limit?: number;
		} = {}
	): Promise<{
		items: SearchActivityItem[];
		total: number;
		maxConsecutiveFailures: number;
		globallyPaused: boolean;
	}> {
		const allStatuses: SearchActivityStatus[] = [
			'searched',
			'found',
			'grabbed',
			'no_results',
			'skipped',
			'error'
		];
		const conditions: SQL[] = [
			inArray(
				monitoringHistory.status,
				params.status && params.status !== 'all' ? [params.status] : allStatuses
			)
		];

		if (params.mediaType === 'movie') {
			conditions.push(sql`${monitoringHistory.movieId} IS NOT NULL`);
		} else if (params.mediaType === 'tv') {
			conditions.push(sql`${monitoringHistory.seriesId} IS NOT NULL`);
		} else if (params.mediaType === 'music') {
			conditions.push(sql`${monitoringHistory.mediaItemId} IS NOT NULL`);
		}

		if (params.startDate) {
			conditions.push(gte(monitoringHistory.executedAt, params.startDate));
		}
		if (params.endDate) {
			conditions.push(lte(monitoringHistory.executedAt, params.endDate + 'T23:59:59.999Z'));
		}

		const MAX_SCAN = 1000;

		const rows = (await db
			.select({
				id: monitoringHistory.id,
				taskType: monitoringHistory.taskType,
				movieId: monitoringHistory.movieId,
				seriesId: monitoringHistory.seriesId,
				seasonNumber: monitoringHistory.seasonNumber,
				episodeId: monitoringHistory.episodeId,
				mediaItemId: monitoringHistory.mediaItemId,
				status: monitoringHistory.status,
				releasesFound: monitoringHistory.releasesFound,
				releaseGrabbed: monitoringHistory.releaseGrabbed,
				queueItemId: monitoringHistory.queueItemId,
				isUpgrade: monitoringHistory.isUpgrade,
				oldScore: monitoringHistory.oldScore,
				newScore: monitoringHistory.newScore,
				indexerName: monitoringHistory.indexerName,
				indexersQueried: monitoringHistory.indexersQueried,
				executedAt: monitoringHistory.executedAt,
				errorMessage: monitoringHistory.errorMessage
			})
			.from(monitoringHistory)
			.where(and(...conditions))
			.orderBy(desc(monitoringHistory.executedAt))
			.limit(MAX_SCAN)
			.all()) as MonitoringHistoryRecord[];

		const mediaMaps = await this.fetchMediaMaps([], [], rows);
		const profileNames = await this.fetchScoringProfileNames(mediaMaps);
		const { missingSearchIntervalHours } = await monitoringScheduler.getSettings();

		let items: SearchActivityItem[] = rows
			.filter((item) => item.executedAt)
			.map((item) =>
				this.toSearchActivityItem(item, mediaMaps, profileNames, missingSearchIntervalHours)
			);

		// Rows arrive ordered by executedAt desc, so keeping the first
		// occurrence of each item key keeps its most recent attempt.
		const seenItemKeys = new Set<string>();
		items = items.filter((item) => {
			const key = item.movieId
				? `movie:${item.movieId}`
				: item.episodeId
					? `episode:${item.episodeId}`
					: item.seriesId && item.seasonNumber !== undefined
						? `season:${item.seriesId}:${item.seasonNumber}`
						: `row:${item.id}`;
			if (seenItemKeys.has(key)) return false;
			seenItemKeys.add(key);
			return true;
		});

		const search = params.search?.trim().toLowerCase();
		if (search) {
			items = items.filter((item) => item.mediaTitle.toLowerCase().includes(search));
		}

		if (params.pausedOnly) {
			items = items.filter((item) => item.autoSearchPaused);
		}

		const sortField = params.sort ?? 'time';
		const order = params.order ?? 'desc';
		const dir = order === 'asc' ? 1 : -1;
		items = [...items].sort((a, b) => {
			switch (sortField) {
				case 'media':
					return dir * a.mediaTitle.localeCompare(b.mediaTitle);
				case 'status':
					return dir * a.status.localeCompare(b.status);
				case 'releasesFound':
					return dir * (a.releasesFound - b.releasesFound);
				case 'failures':
					return dir * (a.consecutiveFailureCount - b.consecutiveFailureCount);
				default:
					return dir * (a.executedAt < b.executedAt ? -1 : a.executedAt > b.executedAt ? 1 : 0);
			}
		});

		const total = items.length;
		const limit = params.limit ?? 25;
		const page = Math.max(1, params.page ?? 1);
		const start = (page - 1) * limit;

		return {
			items: items.slice(start, start + limit),
			total,
			maxConsecutiveFailures: DEFAULT_MAX_CONSECUTIVE_FAILURES,
			globallyPaused: await isAutoSearchGloballyPaused()
		};
	}

	/**
	 * Clear the consecutive-failure counter (FailureCapSpecification) for the
	 * given movies/episodes, unsticking them from the missing-content search
	 * failure cap without waiting for a successful import to reset it
	 * naturally. Called from the Searches tab's "Reset Failure Count" bulk
	 * action.
	 */
	async resetFailureCounts(movieIds: string[], episodeIds: string[]): Promise<void> {
		if (movieIds.length > 0) {
			await db
				.update(movies)
				.set({ consecutiveFailureCount: 0 })
				.where(inArray(movies.id, movieIds));
		}
		if (episodeIds.length > 0) {
			await db
				.update(episodes)
				.set({ consecutiveFailureCount: 0 })
				.where(inArray(episodes.id, episodeIds));
		}
	}

	/**
	 * Set or clear the user-initiated auto-search pause (migration 173) for
	 * any number of movies/episodes in one call. Checked by
	 * MonitoringSearchService independent of `monitored` and the
	 * (missing-content-only) failure cap. Mirrors resetFailureCounts's
	 * array shape so the Searches tab's per-item toggle and its bulk
	 * pause/resume action both go through the same call (single-element
	 * arrays for the former).
	 */
	async setAutoSearchPaused(
		target: { movieIds?: string[]; episodeIds?: string[] },
		paused: boolean
	): Promise<void> {
		if (target.movieIds && target.movieIds.length > 0) {
			await db
				.update(movies)
				.set({ autoSearchPaused: paused })
				.where(inArray(movies.id, target.movieIds));
		}
		if (target.episodeIds && target.episodeIds.length > 0) {
			await db
				.update(episodes)
				.set({ autoSearchPaused: paused })
				.where(inArray(episodes.id, target.episodeIds));
		}
	}

	/**
	 * Global "pause all automatic search" switch, independent of per-item
	 * pause - blocks every MonitoringSearchService entry point, including a
	 * manual "Run Now" on the whole task (unlike per-item pause, which a
	 * single-item manual search still bypasses). See global-search-pause.ts.
	 */
	async getGlobalAutoSearchPaused(): Promise<boolean> {
		return isAutoSearchGloballyPaused();
	}

	async setGlobalAutoSearchPaused(paused: boolean): Promise<void> {
		await setAutoSearchGloballyPaused(paused);
	}

	/** Shared row mapper for fetchSearchActivity and fetchSearchItemDetail's timeline. */
	/** Batch-resolve scoring-profile names for every profile id referenced by mediaMaps. */
	private async fetchScoringProfileNames(mediaMaps: MediaMaps): Promise<Map<string, string>> {
		const profileIds = new Set<string>([
			...Array.from(mediaMaps.movies.values())
				.map((m) => m.scoringProfileId)
				.filter((id): id is string => Boolean(id)),
			...Array.from(mediaMaps.series.values())
				.map((s) => s.scoringProfileId)
				.filter((id): id is string => Boolean(id)),
			...Array.from(mediaMaps.albums.values())
				.map((a) => a.qualityProfileId)
				.filter((id): id is string => Boolean(id))
		]);
		if (profileIds.size === 0) return new Map();

		const rows = await db
			.select({ id: scoringProfiles.id, name: scoringProfiles.name })
			.from(scoringProfiles)
			.where(inArray(scoringProfiles.id, Array.from(profileIds)))
			.all();
		return new Map(rows.map((r) => [r.id, r.name]));
	}

	private toSearchActivityItem(
		item: MonitoringHistoryRecord,
		mediaMaps: MediaMaps,
		profileNames: Map<string, string>,
		missingSearchIntervalHours: number
	): SearchActivityItem {
		const mediaInfo = resolveMonitoringMediaInfo(item, mediaMaps);
		const album = item.mediaItemId ? mediaMaps.albums.get(item.mediaItemId) : undefined;
		const mediaRecord =
			mediaInfo.mediaType === 'movie'
				? item.movieId
					? mediaMaps.movies.get(item.movieId)
					: undefined
				: mediaInfo.mediaType === 'episode' && item.episodeId
					? mediaMaps.episodes.get(item.episodeId)
					: undefined;
		const scoringProfileId =
			mediaInfo.mediaType === 'movie'
				? item.movieId
					? mediaMaps.movies.get(item.movieId)?.scoringProfileId
					: undefined
				: mediaInfo.mediaType === 'album'
					? (album?.qualityProfileId ?? undefined)
					: item.seriesId
						? mediaMaps.series.get(item.seriesId)?.scoringProfileId
						: undefined;
		return {
			id: item.id,
			taskType: item.taskType,
			status: item.status as SearchActivityStatus,
			mediaType: mediaInfo.mediaType,
			movieId: item.movieId ?? undefined,
			seriesId: item.seriesId ?? undefined,
			episodeId: item.episodeId ?? undefined,
			albumId: mediaInfo.mediaType === 'album' ? mediaInfo.mediaId : undefined,
			mediaItemId: item.mediaItemId ?? undefined,
			artistName: mediaInfo.artistName,
			mediaTitle: mediaInfo.mediaTitle,
			mediaYear: mediaInfo.mediaYear,
			seriesTitle: mediaInfo.seriesTitle,
			seasonNumber: mediaInfo.seasonNumber,
			episodeNumber: mediaInfo.episodeNumber,
			consecutiveFailureCount: mediaRecord?.consecutiveFailureCount ?? 0,
			autoSearchPaused: mediaRecord?.autoSearchPaused ?? false,
			qualityProfileName: scoringProfileId ? (profileNames.get(scoringProfileId) ?? null) : null,
			releasesFound: item.releasesFound ?? 0,
			releaseGrabbed: item.releaseGrabbed,
			errorMessage: item.errorMessage,
			executedAt: item.executedAt as string,
			nextAttempt:
				mediaInfo.mediaType === 'album' || !mediaRecord?.lastSearchTime
					? null
					: (getNextSearchTime(
							mediaRecord.lastSearchTime,
							backoffCooldownHours(
								missingSearchIntervalHours,
								mediaRecord?.consecutiveFailureCount ?? 0
							)
						)?.toISOString() ?? null),
			isUpgrade: item.isUpgrade,
			oldScore: item.oldScore,
			newScore: item.newScore,
			indexerName: item.indexerName,
			indexersQueried: item.indexersQueried
		};
	}

	/**
	 * Detail payload for the Searches tab's per-item expand panel: media/
	 * quality-profile info, attempts vs. the failure cap, first/last/next
	 * attempt timestamps (next attempt reuses the same getNextSearchTime
	 * helper and missing_search_interval_hours setting the live
	 * missing-content task itself uses, rather than guessing a default), the
	 * paused flag, and a short recent-attempts timeline.
	 */
	async fetchSearchItemDetail(target: {
		movieId?: string;
		episodeId?: string;
		albumId?: string;
	}): Promise<SearchItemDetail | null> {
		const { movieId, episodeId, albumId } = target;
		if (!movieId && !episodeId && !albumId) return null;

		const { missingSearchIntervalHours } = await monitoringScheduler.getSettings();

		if (albumId) {
			const album = db
				.select({
					id: albums.id,
					mediaItemId: albums.mediaItemId,
					title: albums.title,
					year: albums.year,
					artistName: artists.name,
					qualityProfileId: albums.qualityProfileId,
					lastSearchedAt: albums.lastSearchedAt
				})
				.from(albums)
				.innerJoin(artists, eq(albums.artistId, artists.id))
				.where(eq(albums.id, albumId))
				.get();
			if (!album) return null;

			const [profile, firstAttemptRow, timelineRows] = await Promise.all([
				album.qualityProfileId
					? db.query.scoringProfiles.findFirst({
							where: eq(scoringProfiles.id, album.qualityProfileId)
						})
					: Promise.resolve(undefined),
				db
					.select({ value: min(monitoringHistory.executedAt) })
					.from(monitoringHistory)
					.where(eq(monitoringHistory.mediaItemId, album.mediaItemId))
					.get(),
				db
					.select({
						id: monitoringHistory.id,
						taskType: monitoringHistory.taskType,
						movieId: monitoringHistory.movieId,
						seriesId: monitoringHistory.seriesId,
						seasonNumber: monitoringHistory.seasonNumber,
						episodeId: monitoringHistory.episodeId,
						mediaItemId: monitoringHistory.mediaItemId,
						status: monitoringHistory.status,
						releasesFound: monitoringHistory.releasesFound,
						releaseGrabbed: monitoringHistory.releaseGrabbed,
						queueItemId: monitoringHistory.queueItemId,
						isUpgrade: monitoringHistory.isUpgrade,
						oldScore: monitoringHistory.oldScore,
						newScore: monitoringHistory.newScore,
						indexerName: monitoringHistory.indexerName,
						indexersQueried: monitoringHistory.indexersQueried,
						executedAt: monitoringHistory.executedAt,
						errorMessage: monitoringHistory.errorMessage
					})
					.from(monitoringHistory)
					.where(eq(monitoringHistory.mediaItemId, album.mediaItemId))
					.orderBy(desc(monitoringHistory.executedAt))
					.limit(20)
					.all()
			]);

			const mediaMaps = await this.fetchMediaMaps(
				[],
				[],
				timelineRows as MonitoringHistoryRecord[]
			);

			return {
				mediaType: 'album',
				mediaTitle: album.title,
				mediaYear: album.year,
				artistName: album.artistName,
				qualityProfileName: profile?.name ?? null,
				consecutiveFailureCount: 0,
				maxConsecutiveFailures: DEFAULT_MAX_CONSECUTIVE_FAILURES,
				paused: false,
				firstAttempt: firstAttemptRow?.value ?? null,
				lastAttempt: album.lastSearchedAt ?? null,
				nextAttempt: null,
				timeline: (timelineRows as MonitoringHistoryRecord[]).map((row) =>
					this.toSearchActivityItem(row, mediaMaps, new Map(), missingSearchIntervalHours)
				)
			};
		}

		if (movieId) {
			const movie = await db.query.movies.findFirst({ where: eq(movies.id, movieId) });
			if (!movie) return null;

			const [profile, firstAttemptRow, timelineRows] = await Promise.all([
				movie.scoringProfileId
					? db.query.scoringProfiles.findFirst({
							where: eq(scoringProfiles.id, movie.scoringProfileId)
						})
					: Promise.resolve(undefined),
				db
					.select({ value: min(monitoringHistory.executedAt) })
					.from(monitoringHistory)
					.where(eq(monitoringHistory.movieId, movieId))
					.get(),
				db
					.select({
						id: monitoringHistory.id,
						taskType: monitoringHistory.taskType,
						movieId: monitoringHistory.movieId,
						seriesId: monitoringHistory.seriesId,
						seasonNumber: monitoringHistory.seasonNumber,
						episodeId: monitoringHistory.episodeId,
						status: monitoringHistory.status,
						releasesFound: monitoringHistory.releasesFound,
						releaseGrabbed: monitoringHistory.releaseGrabbed,
						queueItemId: monitoringHistory.queueItemId,
						isUpgrade: monitoringHistory.isUpgrade,
						oldScore: monitoringHistory.oldScore,
						newScore: monitoringHistory.newScore,
						indexerName: monitoringHistory.indexerName,
						indexersQueried: monitoringHistory.indexersQueried,
						executedAt: monitoringHistory.executedAt,
						errorMessage: monitoringHistory.errorMessage
					})
					.from(monitoringHistory)
					.where(eq(monitoringHistory.movieId, movieId))
					.orderBy(desc(monitoringHistory.executedAt))
					.limit(20)
					.all()
			]);

			const mediaMaps = await this.fetchMediaMaps(
				[],
				[],
				timelineRows as MonitoringHistoryRecord[]
			);
			const nextAttempt = getNextSearchTime(
				movie.lastSearchTime,
				backoffCooldownHours(missingSearchIntervalHours, movie.consecutiveFailureCount)
			);

			return {
				mediaType: 'movie',
				mediaTitle: movie.title,
				mediaYear: movie.year,
				qualityProfileName: profile?.name ?? null,
				consecutiveFailureCount: movie.consecutiveFailureCount,
				maxConsecutiveFailures: DEFAULT_MAX_CONSECUTIVE_FAILURES,
				paused: movie.autoSearchPaused,
				firstAttempt: firstAttemptRow?.value ?? null,
				lastAttempt: movie.lastSearchTime ?? null,
				nextAttempt: nextAttempt ? nextAttempt.toISOString() : null,
				timeline: (timelineRows as MonitoringHistoryRecord[]).map((row) =>
					this.toSearchActivityItem(row, mediaMaps, new Map(), missingSearchIntervalHours)
				)
			};
		}

		const episode = await db.query.episodes.findFirst({ where: eq(episodes.id, episodeId!) });
		if (!episode) return null;
		const seriesRow = await db.query.series.findFirst({ where: eq(series.id, episode.seriesId) });

		const [profile, firstAttemptRow, timelineRows] = await Promise.all([
			seriesRow?.scoringProfileId
				? db.query.scoringProfiles.findFirst({
						where: eq(scoringProfiles.id, seriesRow.scoringProfileId)
					})
				: Promise.resolve(undefined),
			db
				.select({ value: min(monitoringHistory.executedAt) })
				.from(monitoringHistory)
				.where(eq(monitoringHistory.episodeId, episode.id))
				.get(),
			db
				.select({
					id: monitoringHistory.id,
					taskType: monitoringHistory.taskType,
					movieId: monitoringHistory.movieId,
					seriesId: monitoringHistory.seriesId,
					seasonNumber: monitoringHistory.seasonNumber,
					episodeId: monitoringHistory.episodeId,
					status: monitoringHistory.status,
					releasesFound: monitoringHistory.releasesFound,
					releaseGrabbed: monitoringHistory.releaseGrabbed,
					queueItemId: monitoringHistory.queueItemId,
					isUpgrade: monitoringHistory.isUpgrade,
					oldScore: monitoringHistory.oldScore,
					newScore: monitoringHistory.newScore,
					indexerName: monitoringHistory.indexerName,
					indexersQueried: monitoringHistory.indexersQueried,
					executedAt: monitoringHistory.executedAt,
					errorMessage: monitoringHistory.errorMessage
				})
				.from(monitoringHistory)
				.where(eq(monitoringHistory.episodeId, episode.id))
				.orderBy(desc(monitoringHistory.executedAt))
				.limit(20)
				.all()
		]);

		const mediaMaps = await this.fetchMediaMaps([], [], timelineRows as MonitoringHistoryRecord[]);
		const nextAttempt = getNextSearchTime(
			episode.lastSearchTime,
			backoffCooldownHours(missingSearchIntervalHours, episode.consecutiveFailureCount)
		);

		return {
			mediaType: 'episode',
			mediaTitle: seriesRow?.title ?? 'Unknown Series',
			mediaYear: seriesRow?.year ?? null,
			seriesTitle: seriesRow?.title,
			seasonNumber: episode.seasonNumber,
			episodeNumber: episode.episodeNumber,
			qualityProfileName: profile?.name ?? null,
			consecutiveFailureCount: episode.consecutiveFailureCount,
			maxConsecutiveFailures: DEFAULT_MAX_CONSECUTIVE_FAILURES,
			paused: episode.autoSearchPaused,
			firstAttempt: firstAttemptRow?.value ?? null,
			lastAttempt: episode.lastSearchTime ?? null,
			nextAttempt: nextAttempt ? nextAttempt.toISOString() : null,
			timeline: (timelineRows as MonitoringHistoryRecord[]).map((row) =>
				this.toSearchActivityItem(row, mediaMaps, new Map(), missingSearchIntervalHours)
			)
		};
	}

	/**
	 * Count monitoring items matching SQL-level filters (no LIMIT cap).
	 * Mirrors the WHERE logic in fetchMonitoringItems, plus excludes
	 * subtitle noise in SQL so the count is accurate.
	 */
	private async countMonitoringItems(
		includeNoResults?: boolean,
		filters: ActivityFilters = {}
	): Promise<number> {
		const baseStatuses = includeNoResults
			? ['no_results', 'error', 'skipped']
			: ['error', 'skipped'];

		let monitoringStatuses = baseStatuses;
		if (filters.status && filters.status !== 'all') {
			if (filters.status === 'failed') {
				monitoringStatuses = baseStatuses.filter((s) => s === 'error');
			} else if (filters.status === 'no_results') {
				monitoringStatuses = baseStatuses.filter((s) => s === 'no_results');
				if (monitoringStatuses.length === 0) return 0;
			} else if (
				filters.status === 'success' ||
				filters.status === 'downloading' ||
				filters.status === 'seeding' ||
				filters.status === 'paused' ||
				filters.status === 'removed' ||
				filters.status === 'rejected'
			) {
				return 0;
			}
		}

		const conditions: SQL[] = [inArray(monitoringHistory.status, monitoringStatuses)];

		// Exclude subtitle noise in SQL (matches the JS filter in fetchMonitoringItems)
		conditions.push(
			sql`NOT (${monitoringHistory.taskType} = 'missingSubtitles' AND ${monitoringHistory.status} = 'no_results')`
		);

		if (filters.mediaType === 'movie') {
			conditions.push(sql`${monitoringHistory.movieId} IS NOT NULL`);
		} else if (filters.mediaType === 'tv') {
			conditions.push(sql`${monitoringHistory.seriesId} IS NOT NULL`);
		} else if (filters.mediaType === 'music') {
			conditions.push(sql`${monitoringHistory.mediaItemId} IS NOT NULL`);
		}
		if (filters.startDate) {
			conditions.push(gte(monitoringHistory.executedAt, filters.startDate));
		}
		if (filters.endDate) {
			const endDateEnd = filters.endDate + 'T23:59:59.999Z';
			conditions.push(lte(monitoringHistory.executedAt, endDateEnd));
		}

		const result = await db
			.select({ count: count() })
			.from(monitoringHistory)
			.where(and(...conditions))
			.get();
		return result?.count ?? 0;
	}

	private async fetchMoveTasks(
		scope: ActivityScope,
		filters: ActivityFilters = {}
	): Promise<MoveTaskRecord[]> {
		const conditions: SQL[] = [sql`${taskHistory.taskId} LIKE 'media-move:%'`];

		const statuses = mapMoveStatusesForScopeAndFilter(scope, filters.status ?? 'all');
		if (statuses.length === 0) return [];
		conditions.push(inArray(taskHistory.status, statuses));

		if (filters.mediaType === 'movie') {
			conditions.push(sql`${taskHistory.taskId} LIKE 'media-move:movie:%'`);
		} else if (filters.mediaType === 'tv') {
			conditions.push(sql`${taskHistory.taskId} LIKE 'media-move:series:%'`);
		} else if (filters.mediaType === 'music') {
			conditions.push(
				sql`(${taskHistory.taskId} LIKE 'media-move:album:%' OR ${taskHistory.taskId} LIKE 'media-move:artist:%')`
			);
		}

		if (filters.protocol && filters.protocol !== 'all') {
			return [];
		}
		if (filters.downloadClientId || filters.indexer) {
			return [];
		}

		if (filters.startDate) {
			conditions.push(gte(taskHistory.startedAt, filters.startDate));
		}
		if (filters.endDate) {
			const endDateEnd = filters.endDate + 'T23:59:59.999Z';
			conditions.push(lte(taskHistory.startedAt, endDateEnd));
		}

		return (await db
			.select({
				id: taskHistory.id,
				taskId: taskHistory.taskId,
				status: taskHistory.status,
				results: taskHistory.results,
				errors: taskHistory.errors,
				startedAt: taskHistory.startedAt,
				completedAt: taskHistory.completedAt
			})
			.from(taskHistory)
			.where(and(...conditions))
			.orderBy(desc(taskHistory.startedAt))
			.limit(500)
			.all()) as MoveTaskRecord[];
	}

	private async countMoveTasks(
		scope: ActivityScope,
		filters: ActivityFilters = {}
	): Promise<number> {
		const conditions: SQL[] = [sql`${taskHistory.taskId} LIKE 'media-move:%'`];

		const statuses = mapMoveStatusesForScopeAndFilter(scope, filters.status ?? 'all');
		if (statuses.length === 0) return 0;
		conditions.push(inArray(taskHistory.status, statuses));

		if (filters.mediaType === 'movie') {
			conditions.push(sql`${taskHistory.taskId} LIKE 'media-move:movie:%'`);
		} else if (filters.mediaType === 'tv') {
			conditions.push(sql`${taskHistory.taskId} LIKE 'media-move:series:%'`);
		} else if (filters.mediaType === 'music') {
			conditions.push(
				sql`(${taskHistory.taskId} LIKE 'media-move:album:%' OR ${taskHistory.taskId} LIKE 'media-move:artist:%')`
			);
		}

		if (filters.protocol && filters.protocol !== 'all') {
			return 0;
		}
		if (filters.downloadClientId || filters.indexer) {
			return 0;
		}

		if (filters.startDate) {
			conditions.push(gte(taskHistory.startedAt, filters.startDate));
		}
		if (filters.endDate) {
			const endDateEnd = filters.endDate + 'T23:59:59.999Z';
			conditions.push(lte(taskHistory.startedAt, endDateEnd));
		}

		const result = await db
			.select({ count: count() })
			.from(taskHistory)
			.where(and(...conditions))
			.get();
		return result?.count ?? 0;
	}

	private transformMoveTasks(tasks: MoveTaskRecord[]): UnifiedActivity[] {
		return tasks
			.map((task) => this.transformMoveTask(task))
			.filter((activity): activity is UnifiedActivity => activity !== null);
	}

	private transformMoveTask(task: MoveTaskRecord): UnifiedActivity | null {
		const parsed = parseMoveTaskId(task.taskId);
		if (!parsed) return null;

		const mediaType =
			parsed.mediaType === 'movie' ? 'movie' : parsed.mediaType === 'series' ? 'episode' : 'album';
		const defaultTitle = { movie: 'Movie', series: 'Series', album: 'Album', artist: 'Artist' }[
			parsed.mediaType
		];
		const results = task.results ?? {};
		const resultsMediaTitle =
			typeof results.mediaTitle === 'string' && results.mediaTitle.trim().length > 0
				? results.mediaTitle.trim()
				: null;
		const mediaTitle = resultsMediaTitle ?? defaultTitle;

		const mappedStatus = mapMoveTaskStatus(task.status);
		const statusReason =
			task.status === 'failed'
				? (task.errors?.[0] ?? 'Failed to move media files')
				: task.status === 'cancelled'
					? (task.errors?.[0] ?? 'Move cancelled')
					: undefined;

		const startedAt = task.startedAt ?? new Date().toISOString();
		const completedAt = task.completedAt ?? null;
		const timeline: ActivityEvent[] = [{ type: 'searched', timestamp: startedAt }];
		if (task.status === 'running') {
			timeline.push({
				type: 'downloading',
				timestamp: startedAt,
				details: 'Moving files to new root folder'
			});
		} else if (task.status === 'completed') {
			timeline.push({
				type: 'imported',
				timestamp: completedAt ?? startedAt,
				details:
					typeof results.destPath === 'string' && results.destPath
						? `Moved to ${results.destPath}`
						: 'Moved to new root folder'
			});
		} else if (task.status === 'failed') {
			timeline.push({
				type: 'failed',
				timestamp: completedAt ?? startedAt,
				details: statusReason
			});
		} else if (task.status === 'cancelled') {
			timeline.push({
				type: 'removed',
				timestamp: completedAt ?? startedAt,
				details: statusReason
			});
		}

		return {
			id: `task-${task.id}`,
			activitySource: 'task',
			taskType: 'media_move',
			mediaType,
			// Activity has no artist kind, so an artist move is shown without a link
			// rather than pointing at an album page that does not exist.
			mediaId: parsed.mediaType === 'artist' ? '' : parsed.mediaId,
			mediaTitle,
			mediaYear: null,
			seriesId: mediaType === 'episode' ? parsed.mediaId : undefined,
			seriesTitle: mediaType === 'episode' ? mediaTitle : undefined,
			releaseTitle: 'Move media files to new root folder',
			quality: null,
			releaseGroup: null,
			size: typeof results.size === 'number' ? results.size : null,
			indexerId: null,
			indexerName: null,
			protocol: null,
			importedPath:
				task.status === 'completed' && typeof results.destPath === 'string'
					? results.destPath
					: undefined,
			status: mappedStatus,
			statusReason,
			isUpgrade: false,
			timeline,
			startedAt,
			completedAt,
			lastAttemptAt: task.status === 'failed' ? (completedAt ?? startedAt) : null
		};
	}

	private async fetchMediaMaps(
		activeDownloads: DownloadQueueRecord[],
		historyItems: DownloadHistoryRecord[],
		monitoringItems: MonitoringHistoryRecord[]
	): Promise<MediaMaps> {
		// Collect all IDs
		const mediaItemIds = new Set<string>(
			[...activeDownloads, ...historyItems, ...monitoringItems].flatMap((item) =>
				item.mediaItemId ? [item.mediaItemId] : []
			)
		);

		const movieIds = new Set<string>([
			...activeDownloads.filter((d) => d.movieId).map((d) => d.movieId!),
			...historyItems.filter((h) => h.movieId).map((h) => h.movieId!),
			...monitoringItems.filter((m) => m.movieId).map((m) => m.movieId!)
		]);

		const seriesIds = new Set<string>([
			...activeDownloads.filter((d) => d.seriesId).map((d) => d.seriesId!),
			...historyItems.filter((h) => h.seriesId).map((h) => h.seriesId!),
			...monitoringItems.filter((m) => m.seriesId).map((m) => m.seriesId!)
		]);

		const episodeIds = new Set<string>([
			...activeDownloads.filter((d) => d.episodeIds).flatMap((d) => d.episodeIds || []),
			...historyItems.filter((h) => h.episodeIds).flatMap((h) => h.episodeIds || []),
			...monitoringItems.filter((m) => m.episodeId).map((m) => m.episodeId!)
		]);

		// Fetch movies and episodes in parallel first so we can bridge episode → series
		const [moviesData, episodesData, albumsData] = await Promise.all([
			movieIds.size > 0
				? db
						.select({
							id: movies.id,
							title: movies.title,
							year: movies.year,
							consecutiveFailureCount: movies.consecutiveFailureCount,
							autoSearchPaused: movies.autoSearchPaused,
							scoringProfileId: movies.scoringProfileId,
							lastSearchTime: movies.lastSearchTime
						})
						.from(movies)
						.where(inArray(movies.id, Array.from(movieIds)))
						.all()
				: Promise.resolve([]),
			episodeIds.size > 0
				? db
						.select({
							id: episodes.id,
							seriesId: episodes.seriesId,
							episodeNumber: episodes.episodeNumber,
							seasonNumber: episodes.seasonNumber,
							consecutiveFailureCount: episodes.consecutiveFailureCount,
							autoSearchPaused: episodes.autoSearchPaused,
							lastSearchTime: episodes.lastSearchTime
						})
						.from(episodes)
						.where(inArray(episodes.id, Array.from(episodeIds)))
						.all()
				: Promise.resolve([]),
			mediaItemIds.size > 0
				? db
						.select({
							mediaItemId: albums.mediaItemId,
							id: albums.id,
							title: albums.title,
							year: albums.year,
							artistId: artists.id,
							artistName: artists.name,
							qualityProfileId: albums.qualityProfileId
						})
						.from(albums)
						.innerJoin(artists, eq(albums.artistId, artists.id))
						.where(inArray(albums.mediaItemId, Array.from(mediaItemIds)))
						.all()
				: Promise.resolve([])
		]);

		// Include series IDs bridged from episodes whose monitoringHistory row lacks seriesId
		// (older records written before the source fix was applied)
		for (const ep of episodesData) {
			if (ep.seriesId) seriesIds.add(ep.seriesId);
		}

		const seriesData =
			seriesIds.size > 0
				? await db
						.select({
							id: series.id,
							title: series.title,
							year: series.year,
							scoringProfileId: series.scoringProfileId
						})
						.from(series)
						.where(inArray(series.id, Array.from(seriesIds)))
						.all()
				: [];

		return {
			movies: new Map(moviesData.map((m) => [m.id, m])),
			series: new Map(seriesData.map((s) => [s.id, s])),
			albums: new Map(albumsData.map((a) => [a.mediaItemId, a])),
			episodes: new Map(
				episodesData.map((e) => [
					e.id,
					{
						id: e.id,
						seriesId: e.seriesId,
						episodeNumber: e.episodeNumber,
						seasonNumber: e.seasonNumber,
						consecutiveFailureCount: e.consecutiveFailureCount,
						autoSearchPaused: e.autoSearchPaused,
						lastSearchTime: e.lastSearchTime
					}
				])
			)
		};
	}

	private async fetchMonitoringForQueue(
		queueIds: string[]
	): Promise<Map<string, MonitoringHistoryRecord[]>> {
		if (queueIds.length === 0) return new Map();

		const linkedMonitoring = await db
			.select()
			.from(monitoringHistory)
			.where(inArray(monitoringHistory.queueItemId, queueIds))
			.all();

		const map = new Map<string, MonitoringHistoryRecord[]>();
		for (const m of linkedMonitoring) {
			if (m.queueItemId) {
				const existing = map.get(m.queueItemId) || [];
				existing.push(m);
				map.set(m.queueItemId, existing);
			}
		}
		return map;
	}

	private transformQueueItems(
		downloads: DownloadQueueRecord[],
		mediaMaps: MediaMaps,
		monitoringByQueueId: Map<string, MonitoringHistoryRecord[]>
	): UnifiedActivity[] {
		return downloads.map((download) =>
			this.transformQueueItem(download, mediaMaps, monitoringByQueueId.get(download.id) || [])
		);
	}

	private transformHistoryItems(
		historyItems: DownloadHistoryRecord[],
		mediaMaps: MediaMaps,
		activeDownloads: DownloadQueueRecord[],
		failedQueueIndex?: Map<string, string>,
		blocklistIndex?: Map<string, BlocklistEntryInfo>
	): UnifiedActivity[] {
		// Build the active queue index once for all history items (O(n) build, O(1) lookups)
		const activeIndex = this.deduplicationService.buildActiveQueueIndex(activeDownloads);

		return historyItems
			.map((history) =>
				this.transformHistoryItemWithIndex(
					history,
					mediaMaps,
					activeIndex,
					failedQueueIndex,
					blocklistIndex
				)
			)
			.filter((activity): activity is UnifiedActivity => activity !== null);
	}

	/**
	 * Internal transform using a pre-built active queue index for O(1) dedup lookups.
	 */
	private transformHistoryItemWithIndex(
		history: DownloadHistoryRecord,
		mediaMaps: MediaMaps,
		activeIndex: ActiveQueueIndex,
		failedQueueIndex?: Map<string, string>,
		blocklistIndex?: Map<string, BlocklistEntryInfo>
	): UnifiedActivity | null {
		if (this.deduplicationService.isHistoryRepresentedByActiveQueueIndexed(history, activeIndex)) {
			return null;
		}

		const blocklistEntry = findBlocklistEntry(history, blocklistIndex);
		const timeline = buildHistoryTimeline(history, blocklistEntry);
		const mediaInfo = resolveMediaInfo(history, mediaMaps);
		const queueItemId =
			history.status === 'failed' ? findFailedQueueItemId(history, failedQueueIndex) : undefined;

		return {
			id: `history-${history.id}`,
			activitySource: 'download_history' as const,
			mediaType: mediaInfo.mediaType,
			mediaId: mediaInfo.mediaId,
			mediaTitle: mediaInfo.mediaTitle,
			mediaYear: mediaInfo.mediaYear,
			seriesId: mediaInfo.seriesId,
			seriesTitle: mediaInfo.seriesTitle,
			seasonNumber: mediaInfo.seasonNumber,
			episodeNumber: mediaInfo.episodeNumber,
			artistId: mediaInfo.artistId,
			artistName: mediaInfo.artistName,
			episodeIds: history.episodeIds ?? undefined,
			releaseTitle: history.title,
			quality: history.quality ?? null,
			releaseGroup: history.releaseGroup ?? null,
			size: history.size ?? null,
			indexerId: history.indexerId ?? null,
			indexerName: history.indexerName ?? null,
			protocol: (history.protocol as 'torrent' | 'usenet' | 'streaming') ?? null,
			downloadClientId: history.downloadClientId ?? null,
			downloadClientName: history.downloadClientName ?? null,
			status: history.status as ActivityStatus,
			statusReason: history.statusReason ?? undefined,
			isUpgrade: history.isUpgrade ?? false,
			grabReason: history.grabReason ?? null,
			timeline,
			startedAt:
				history.createdAt ||
				history.importedAt ||
				history.completedAt ||
				history.grabbedAt ||
				new Date().toISOString(),
			completedAt: history.importedAt || history.completedAt || null,
			queueItemId,
			downloadHistoryId: history.id,
			importedPath: history.importedPath ?? undefined,
			transferMode: (history.transferMode as UnifiedActivity['transferMode']) ?? undefined,
			isBlocklisted: blocklistEntry ? isBlocklistEntryActive(blocklistEntry) : false
		};
	}

	private transformMonitoringItems(
		monitoringItems: MonitoringHistoryRecord[],
		mediaMaps: MediaMaps
	): UnifiedActivity[] {
		const processedKeys = new Set<string>();
		return monitoringItems
			.map((mon) => this.transformMonitoringItem(mon, mediaMaps, processedKeys))
			.filter((activity): activity is UnifiedActivity => activity !== null);
	}
}

// Export singleton instance
export const activityService = ActivityService.getInstance();
