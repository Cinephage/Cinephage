/**
 * Watchlist Sync Task
 *
 * Reads the Trakt and Plex watchlists users linked in their profile and turns
 * the titles they added into requests.
 */

import { getWatchlistService } from '#lib/server/watchlists/WatchlistService.js';
import type { TaskResult } from '../MonitoringScheduler.js';
import type { TaskExecutionContext } from '#lib/server/tasks/TaskExecutionContext.js';

export async function executeWatchlistSyncTask(
	ctx: TaskExecutionContext | null
): Promise<TaskResult> {
	const executedAt = new Date();
	const { requested, errors } = await getWatchlistService().syncAll(() => ctx?.checkCancelled());
	return {
		taskType: 'watchlist-sync',
		itemsProcessed: requested,
		itemsGrabbed: 0,
		errors,
		executedAt
	};
}
