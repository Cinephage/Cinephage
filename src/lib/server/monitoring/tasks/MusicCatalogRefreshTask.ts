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
import { autoLinkArtist, untriedArtistIds } from '#lib/server/music/artist-link.js';

const logger = createChildLogger({ module: 'MusicCatalogRefreshTask', logDomain: 'monitoring' });

export async function executeMusicCatalogRefreshTask(
	ctx: TaskExecutionContext | null
): Promise<TaskResult> {
	const executedAt = new Date();
	// Artists added before linking existed, or whose attempt hit an error.
	for (const artistId of untriedArtistIds()) {
		ctx?.checkCancelled();
		await autoLinkArtist(artistId).catch((error) =>
			logger.warn(
				{ artistId, err: error instanceof Error ? error.message : String(error) },
				'[MusicCatalogRefreshTask] artist link failed'
			)
		);
	}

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
