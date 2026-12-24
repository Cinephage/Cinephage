/**
 * Refresh Music Catalog Task
 *
 * Keeps the local copy of MusicBrainz for library artists filled and current.
 * Free once done: an artist is re-read weekly and a tracklist only once.
 */
import { createChildLogger } from '#lib/logging/index.js';
import type { TaskResult } from '../MonitoringScheduler.js';
import type { TaskExecutionContext } from '#lib/server/tasks/TaskExecutionContext.js';
import { refreshMusicCatalog } from '#lib/server/music/catalog-cache.js';

const logger = createChildLogger({ module: 'MusicCatalogRefreshTask', logDomain: 'monitoring' });

export async function executeMusicCatalogRefreshTask(
	ctx: TaskExecutionContext | null
): Promise<TaskResult> {
	const executedAt = new Date();
	const summary = await refreshMusicCatalog(ctx);
	logger.info({ ...summary }, '[MusicCatalogRefreshTask] Finished');

	return {
		taskType: 'music-catalog-refresh',
		itemsProcessed: summary.artists + summary.albums,
		itemsGrabbed: 0,
		errors: summary.failed,
		executedAt
	};
}
