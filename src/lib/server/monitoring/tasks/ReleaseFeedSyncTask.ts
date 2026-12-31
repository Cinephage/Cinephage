/**
 * Release Feed Sync Task
 *
 * Checks the newest releases of the indexers for missing content and upgrades.
 * One request per indexer covers the whole library, so it can run far more often
 * than the searches, which ask for every item.
 */

import { inArray } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { episodes, monitoringHistory } from '#lib/server/db/schema.js';
import { createChildLogger } from '#lib/logging/index.js';
import { TaskCancelledException } from '#lib/server/tasks/TaskCancelledException.js';
import type { TaskExecutionContext } from '#lib/server/tasks/TaskExecutionContext.js';
import { releaseFeedService } from '../feed/ReleaseFeedService.js';
import type { TaskResult } from '../MonitoringScheduler.js';
import type { ItemSearchResult } from '../search/MonitoringSearchService.js';

const logger = createChildLogger({ module: 'ReleaseFeedSyncTask', logDomain: 'monitoring' });

/**
 * Execute release feed sync task
 * @param ctx - Execution context for cancellation support and activity tracking
 */
export async function executeReleaseFeedSyncTask(
	ctx: TaskExecutionContext | null
): Promise<TaskResult> {
	const executedAt = new Date();
	logger.info({ taskHistoryId: ctx?.historyId }, '[ReleaseFeedSyncTask] Starting');

	try {
		ctx?.checkCancelled();
		const { results, waitingForImport, ...details } = await releaseFeedService.sync(
			ctx?.abortSignal
		);
		await recordHistory(results?.items ?? [], executedAt, ctx?.historyId);
		// Only now: what was grabbed before a cancel belongs in the history too.
		if (results?.cancelled) throw new TaskCancelledException(ctx?.taskId ?? 'releaseFeedSync');

		const result: TaskResult = {
			taskType: 'releaseFeedSync',
			itemsProcessed: results?.summary.searched ?? 0,
			itemsGrabbed: results?.summary.grabbed ?? 0,
			errors: results?.summary.errors ?? 0,
			executedAt,
			details: { ...details },
			waitingForImport
		};
		logger.info({ ...result }, '[ReleaseFeedSyncTask] Completed');
		return result;
	} catch (error) {
		if (!TaskCancelledException.isTaskCancelled(error)) {
			logger.error({ err: error }, '[ReleaseFeedSyncTask] Task failed');
		}
		throw error;
	}
}

/**
 * Only what was grabbed or went wrong: unlike in a search, nobody asked for the
 * items a release was turned down for, and there are some in every run.
 */
async function recordHistory(
	items: ItemSearchResult[],
	executedAt: Date,
	taskHistoryId: string | undefined
): Promise<void> {
	const relevant = items.filter((item) => item.grabbed || item.error);
	if (relevant.length === 0) return;

	const episodeIds = relevant.filter((i) => i.itemType === 'episode').map((i) => i.itemId);
	const seriesOfEpisodes = new Map(
		(
			await db
				.select({ id: episodes.id, seriesId: episodes.seriesId })
				.from(episodes)
				.where(inArray(episodes.id, episodeIds))
		).map((episode) => [episode.id, episode.seriesId])
	);

	for (const item of relevant) {
		const isEpisode = item.itemType === 'episode';
		// A season pack is listed for its season, not for the episode it stands for.
		const isSeasonPack = item.seasonNumber !== undefined;
		await db.insert(monitoringHistory).values({
			taskHistoryId,
			taskType: 'releaseFeedSync',
			movieId: isEpisode ? undefined : item.itemId,
			episodeId: isEpisode && !isSeasonPack ? item.itemId : undefined,
			seriesId: isEpisode ? seriesOfEpisodes.get(item.itemId) : undefined,
			seasonNumber: item.seasonNumber,
			status: item.grabbed ? 'grabbed' : 'error',
			releasesFound: item.releasesFound,
			releaseGrabbed: item.grabbedRelease,
			queueItemId: item.queueItemId,
			isUpgrade: item.isUpgrade ?? false,
			errorMessage: item.error,
			indexerId: item.indexerId,
			indexerName: item.indexerName,
			executedAt: executedAt.toISOString()
		});
	}
}
