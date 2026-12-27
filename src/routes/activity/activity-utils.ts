/**
 * Pure utility functions for the Activity page.
 *
 * These are stateless helpers extracted from +page.svelte so they
 * can be tested in isolation and reused by sub-components.
 */

import { getActivityAudioCodec } from '#lib/utils/audio-codec.js';
import type {
	ActivityFilters as FiltersType,
	ActivityStatus,
	UnifiedActivity
} from '#lib/types/activity.js';
import { isActiveActivity, isDownloadingTileStatus } from '#lib/types/activity.js';
import {
	ACTIVE_TAB_STATUSES,
	ACTIVITY_PAGE_SIZE,
	BASE_FILTERS,
	HISTORY_TAB_STATUSES,
	type ActivityTab,
	type QueueCardStats
} from './activity-constants.js';

// ── Filter helpers ────────────────────────────────────────────────────

export function createDefaultFilters(): FiltersType {
	return { ...BASE_FILTERS };
}

export function getAllowedStatuses(tab: ActivityTab): NonNullable<FiltersType['status']>[] {
	return tab === 'active' ? ACTIVE_TAB_STATUSES : HISTORY_TAB_STATUSES;
}

export function normalizeFiltersForTab(nextFilters: FiltersType, tab: ActivityTab): FiltersType {
	const normalized = { ...nextFilters };
	const status = normalized.status ?? 'all';
	if (!getAllowedStatuses(tab).includes(status)) {
		normalized.status = 'all';
	}

	if (tab === 'active') {
		normalized.includeNoResults = undefined;
	}

	return normalized;
}

// ── Activity classification ───────────────────────────────────────────

export function isHistoryActivity(activity: UnifiedActivity): boolean {
	const isHistoryRow =
		activity.id.startsWith('history-') ||
		activity.id.startsWith('monitoring-') ||
		activity.id.startsWith('task-');
	if (!isHistoryRow) return false;

	return true;
}

export function isQueueActivityId(activityId: string): boolean {
	return activityId.startsWith('queue-');
}

// ── Normalization ─────────────────────────────────────────────────────

export function normalizeActivityStatus(status: unknown): ActivityStatus {
	switch (status) {
		case 'imported':
		case 'streaming':
		case 'downloading':
		case 'seeding':
		case 'paused':
		case 'failed':
		case 'search_error':
		case 'rejected':
		case 'removed':
		case 'no_results':
		case 'searching':
			return status;
		default:
			return 'downloading';
	}
}

export function normalizeActivity(activity: Partial<UnifiedActivity>): UnifiedActivity | null {
	if (!activity.id) return null;

	// Infer activitySource from id prefix if not provided
	const activitySource =
		activity.activitySource ??
		(activity.id.startsWith('queue-')
			? 'queue'
			: activity.id.startsWith('monitoring-')
				? 'monitoring'
				: activity.id.startsWith('task-')
					? 'task'
					: 'download_history');

	return {
		id: activity.id,
		activitySource,
		taskType: activity.taskType,
		mediaType:
			activity.mediaType === 'episode'
				? 'episode'
				: activity.mediaType === 'album'
					? 'album'
					: 'movie',
		mediaId: activity.mediaId ?? '',
		mediaTitle: activity.mediaTitle ?? 'Unknown',
		mediaYear: activity.mediaYear ?? null,
		artistId: activity.artistId,
		artistName: activity.artistName,
		seriesId: activity.seriesId,
		seriesTitle: activity.seriesTitle,
		seasonNumber: activity.seasonNumber,
		episodeNumber: activity.episodeNumber,
		episodeIds: activity.episodeIds,
		releaseTitle: activity.releaseTitle ?? null,
		quality: activity.quality ?? null,
		releaseGroup: activity.releaseGroup ?? null,
		size: activity.size ?? null,
		indexerId: activity.indexerId ?? null,
		indexerName: activity.indexerName ?? null,
		protocol: activity.protocol ?? null,
		downloadClientId: activity.downloadClientId ?? null,
		downloadClientName: activity.downloadClientName ?? null,
		status: normalizeActivityStatus(activity.status),
		queueStatus: activity.queueStatus,
		statusReason: activity.statusReason,
		downloadProgress: activity.downloadProgress,
		isUpgrade: activity.isUpgrade ?? false,
		grabReason: activity.grabReason ?? null,
		oldScore: activity.oldScore,
		newScore: activity.newScore,
		timeline: Array.isArray(activity.timeline) ? activity.timeline : [],
		startedAt: activity.startedAt ?? new Date().toISOString(),
		completedAt: activity.completedAt ?? null,
		lastAttemptAt: activity.lastAttemptAt ?? null,
		queueItemId: activity.queueItemId,
		downloadHistoryId: activity.downloadHistoryId,
		monitoringHistoryId: activity.monitoringHistoryId,
		importedPath: activity.importedPath
	};
}

// ── Sorting ───────────────────────────────────────────────────────────

export function compareActivityPriority(a: UnifiedActivity, b: UnifiedActivity): number {
	const aPriority = a.status === 'downloading' || a.status === 'seeding' ? 0 : 1;
	const bPriority = b.status === 'downloading' || b.status === 'seeding' ? 0 : 1;
	return aPriority - bPriority;
}

export function getSortValue(activity: UnifiedActivity, field: string): string | number {
	switch (field) {
		case 'time': {
			// For completed items, sort by completion time
			if (
				activity.completedAt &&
				(activity.status === 'imported' ||
					activity.status === 'streaming' ||
					activity.status === 'removed' ||
					activity.status === 'rejected' ||
					activity.status === 'no_results' ||
					activity.status === 'search_error')
			) {
				return activity.completedAt;
			}
			// For failed/search_error items, use the most recent attempt time if available
			if (
				(activity.status === 'failed' || activity.status === 'search_error') &&
				activity.lastAttemptAt
			) {
				return activity.lastAttemptAt;
			}
			// For active items, use startedAt
			return activity.startedAt;
		}
		case 'media':
			return activity.mediaTitle.toLowerCase();
		case 'size':
			return activity.size || 0;
		case 'status':
			return activity.status;
		case 'release':
			return activity.releaseTitle?.toLowerCase() || '';
		default:
			return activity.startedAt;
	}
}

export function sortActivitiesList(
	list: UnifiedActivity[],
	field: string,
	direction: 'asc' | 'desc'
): UnifiedActivity[] {
	return [...list].sort((a, b) => {
		const priorityComparison = compareActivityPriority(a, b);
		if (priorityComparison !== 0) {
			return priorityComparison;
		}

		const aVal = getSortValue(a, field);
		const bVal = getSortValue(b, field);

		let comparison = 0;
		if (aVal < bVal) comparison = -1;
		if (aVal > bVal) comparison = 1;

		if (comparison === 0) {
			const aTime = new Date(a.startedAt).getTime();
			const bTime = new Date(b.startedAt).getTime();
			comparison = aTime < bTime ? -1 : aTime > bTime ? 1 : 0;
		}

		return direction === 'asc' ? comparison : -comparison;
	});
}

// ── Queue stats parsing ───────────────────────────────────────────────

export function readQueueStatsNumber(value: unknown): number {
	const numeric = typeof value === 'number' ? value : Number(value ?? 0);
	return Number.isFinite(numeric) ? numeric : 0;
}

/**
 * Turns an activity summary (or server card stats) into the tile numbers.
 * A summary counts importing rows on their own; the tiles have no Importing
 * tile, so they go under Downloading, and Total stays the sum of the tiles.
 */
export function parseQueueStats(
	rawStats: (Partial<QueueCardStats> & { importingCount?: unknown }) | null | undefined
): QueueCardStats {
	return {
		totalCount: readQueueStatsNumber(rawStats?.totalCount),
		downloadingCount:
			readQueueStatsNumber(rawStats?.downloadingCount) +
			readQueueStatsNumber(rawStats?.importingCount),
		seedingCount: readQueueStatsNumber(rawStats?.seedingCount),
		pausedCount: readQueueStatsNumber(rawStats?.pausedCount),
		failedCount: readQueueStatsNumber(rawStats?.failedCount)
	};
}

export function createDefaultQueueCardStats(): QueueCardStats {
	return {
		totalCount: 0,
		downloadingCount: 0,
		seedingCount: 0,
		pausedCount: 0,
		failedCount: 0
	};
}

// ── URL query string builder ──────────────────────────────────────────

export function buildFilterQueryString(f: FiltersType, tab: ActivityTab): string {
	const params = new URLSearchParams();
	params.set('tab', tab);
	if (f.status !== 'all') params.set('status', f.status!);
	if (f.mediaType !== 'all') params.set('mediaType', f.mediaType!);
	if (f.search) params.set('search', f.search);
	if (f.protocol !== 'all') params.set('protocol', f.protocol!);
	if (f.indexer) params.set('indexer', f.indexer);
	if (f.releaseGroup) params.set('releaseGroup', f.releaseGroup);
	if (f.resolution) params.set('resolution', f.resolution);
	if (f.audioCodec) params.set('audioCodec', f.audioCodec);
	if (f.isUpgrade) params.set('isUpgrade', 'true');
	if (f.grabReason) params.set('grabReason', f.grabReason);
	if (f.includeNoResults) params.set('includeNoResults', 'true');
	if (f.downloadClientId) params.set('downloadClientId', f.downloadClientId);
	if (f.startDate) params.set('startDate', f.startDate);
	if (f.endDate) params.set('endDate', f.endDate);
	if (f.unmatchedStatus && f.unmatchedStatus !== 'all') {
		params.set('unmatchedStatus', f.unmatchedStatus);
	}
	return params.toString();
}

export function buildActivityApiQueryString(
	f: FiltersType,
	tab: ActivityTab,
	options: {
		limit?: number;
		offset?: number;
		sort?: string;
		direction?: 'asc' | 'desc';
	} = {}
): string {
	const params = new URLSearchParams(buildFilterQueryString(f, tab));
	params.delete('tab');
	params.set('scope', tab);
	if (options.limit !== undefined) params.set('limit', String(options.limit));
	if (options.offset !== undefined) params.set('offset', String(options.offset));
	if (options.sort !== undefined) params.set('sort', options.sort);
	if (options.direction !== undefined) params.set('direction', options.direction);
	return params.toString();
}

function getActivityFilterTime(activity: UnifiedActivity): number {
	const candidate = activity.lastAttemptAt || activity.completedAt || activity.startedAt;
	const time = new Date(candidate).getTime();
	return Number.isFinite(time) ? time : 0;
}

export function matchesActivityFilters(
	activity: UnifiedActivity,
	filters: FiltersType,
	tab: ActivityTab
): boolean {
	const inScope = tab === 'active' ? isActiveActivity(activity) : !isActiveActivity(activity);
	if (!inScope) return false;

	const status = filters.status ?? 'all';
	if (status !== 'all') {
		if (status === 'success') {
			if (activity.status !== 'imported') return false;
		} else if (status === 'downloading' && tab === 'active') {
			// Same rule as the Downloading tile: importing rows belong to it.
			if (!isDownloadingTileStatus(activity.status)) return false;
		} else if (activity.status !== status) {
			return false;
		}
	}

	if (filters.mediaType === 'movie' && activity.mediaType !== 'movie') return false;
	if (filters.mediaType === 'tv' && activity.mediaType !== 'episode') return false;
	if (filters.mediaType === 'music' && activity.mediaType !== 'album') return false;

	if (filters.protocol && filters.protocol !== 'all' && activity.protocol !== filters.protocol) {
		return false;
	}

	if (filters.indexer) {
		if ((activity.indexerName ?? '').toLowerCase() !== filters.indexer.toLowerCase()) return false;
	}

	if (filters.downloadClientId && activity.downloadClientId !== filters.downloadClientId) {
		return false;
	}

	if (filters.search) {
		const searchLower = filters.search.toLowerCase();
		const matchesSearch =
			activity.mediaTitle.toLowerCase().includes(searchLower) ||
			activity.releaseTitle?.toLowerCase().includes(searchLower) ||
			activity.seriesTitle?.toLowerCase().includes(searchLower) ||
			activity.releaseGroup?.toLowerCase().includes(searchLower) ||
			activity.indexerName?.toLowerCase().includes(searchLower);
		if (!matchesSearch) return false;
	}

	if (filters.releaseGroup) {
		if (!activity.releaseGroup?.toLowerCase().includes(filters.releaseGroup.toLowerCase())) {
			return false;
		}
	}

	if (filters.resolution) {
		if (activity.quality?.resolution?.toLowerCase() !== filters.resolution.toLowerCase()) {
			return false;
		}
	}

	if (filters.audioCodec && getActivityAudioCodec(activity) !== filters.audioCodec) {
		return false;
	}

	if (filters.isUpgrade !== undefined && activity.isUpgrade !== filters.isUpgrade) {
		return false;
	}

	if (filters.grabReason && activity.grabReason !== filters.grabReason) {
		return false;
	}

	if (tab === 'history' && !filters.includeNoResults && activity.status === 'no_results') {
		return false;
	}

	const activityTime = getActivityFilterTime(activity);
	if (filters.startDate) {
		const startTime = new Date(filters.startDate).getTime();
		if (Number.isFinite(startTime) && activityTime < startTime) return false;
	}
	if (filters.endDate) {
		const endTime = new Date(`${filters.endDate}T23:59:59.999`).getTime();
		if (Number.isFinite(endTime) && activityTime > endTime) return false;
	}

	return true;
}

// ── Queue action error parsing ────────────────────────────────────────

export async function getQueueActionErrorMessage(
	response: Response,
	fallback: string
): Promise<string> {
	let message = fallback;
	try {
		const payload = await response.json();
		if (payload?.message && typeof payload.message === 'string') {
			message = payload.message;
		} else if (payload?.error && typeof payload.error === 'string') {
			message = payload.error;
		}
	} catch {
		// Ignore JSON parse errors and fall back to default message.
	}
	return message;
}

// ── Live list updates ─────────────────────────────────────────────────

export interface ActivityUpsertResult {
	activities: UnifiedActivity[];
	total: number;
	/**
	 * True when the list or the counts may be out of date: a row joined or left
	 * the list, moved to another tile, or is not on the loaded page. The live
	 * stream does not carry the card counts, so the page re-reads list and
	 * counts from the server then; otherwise the heading and the tiles drift
	 * apart.
	 */
	needsRefresh: boolean;
}

/** The stats tile a row is counted in. */
function tileOf(status: UnifiedActivity['status']): string {
	return isDownloadingTileStatus(status) ? 'downloading' : status;
}

function removeStaleQueueLinkedRows(
	activities: UnifiedActivity[],
	queueActivity: UnifiedActivity
): UnifiedActivity[] {
	if (!isQueueActivityId(queueActivity.id) || !queueActivity.queueItemId) {
		return activities;
	}
	const kept = activities.filter(
		(activity) =>
			activity.id === queueActivity.id ||
			isQueueActivityId(activity.id) ||
			activity.queueItemId !== queueActivity.queueItemId
	);
	// Keep the same array when nothing was dropped, so an in-place update
	// does not make the page re-sort the whole list.
	return kept.length === activities.length ? activities : kept;
}

/**
 * Applies one live (SSE) activity to the loaded page: updates a known row in
 * place, drops it when it leaves the current tab or filter, and removes history
 * rows that the queue row now stands for.
 *
 * Only a download that has just been added (`isNew`) joins the page at once. Any
 * other unknown row may simply be on another page: adding it would show the
 * whole queue on one page and count the row twice.
 */
export function upsertActivityInList(
	activities: UnifiedActivity[],
	total: number,
	activity: UnifiedActivity,
	filters: FiltersType,
	tab: ActivityTab,
	isNew = false
): ActivityUpsertResult {
	const inScope = matchesActivityFilters(activity, filters, tab);
	const existing = activities.find((entry) => entry.id === activity.id);

	if (existing) {
		if (!inScope) {
			return {
				activities: activities.filter((entry) => entry.id !== activity.id),
				total: Math.max(0, total - 1),
				needsRefresh: true
			};
		}

		const previousTile = tileOf(existing.status);
		Object.assign(existing, activity);
		const next = removeStaleQueueLinkedRows(activities, existing);
		const removed = activities.length - next.length;
		return {
			activities: next,
			total: Math.max(0, total - removed),
			needsRefresh: removed > 0 || tileOf(existing.status) !== previousTile
		};
	}

	if (!inScope) {
		return { activities, total, needsRefresh: false };
	}

	if (!isNew) {
		return { activities, total, needsRefresh: true };
	}

	const added = [activity, ...activities];
	const next = removeStaleQueueLinkedRows(added, activity);
	const removed = added.length - next.length;
	return {
		activities: next.slice(0, ACTIVITY_PAGE_SIZE),
		total: Math.max(0, total + 1 - removed),
		needsRefresh: true
	};
}
