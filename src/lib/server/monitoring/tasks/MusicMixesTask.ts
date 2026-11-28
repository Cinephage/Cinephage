/**
 * Rebuild Music Mixes Task
 *
 * Builds the day's mixes from what the listener actually plays and writes them
 * to the media server as playlists. Nothing is acquired and nothing is played
 * here: the tracks are already in the library, and the player stays the media
 * server's job.
 *
 * Deterministic per day, so a manual run after the scheduled one reproduces the
 * same lists instead of reshuffling them.
 */

import { createChildLogger } from '#lib/logging/index.js';
import type { TaskResult } from '../MonitoringScheduler.js';
import type { TaskExecutionContext } from '#lib/server/tasks/TaskExecutionContext.js';
import { regenerateDailyMixes } from '#lib/server/music/mixes/service.js';

const logger = createChildLogger({ module: 'MusicMixesTask', logDomain: 'monitoring' });

export async function executeMusicMixesTask(ctx: TaskExecutionContext | null): Promise<TaskResult> {
	const executedAt = new Date();
	logger.info('[MusicMixesTask] Starting daily mix rebuild');

	ctx?.checkCancelled();

	const result = await regenerateDailyMixes();

	logger.info({ ...result }, '[MusicMixesTask] Daily mix rebuild finished');

	return {
		taskType: 'music-mixes',
		itemsProcessed: result.mixes,
		itemsGrabbed: 0,
		errors: result.errors.length,
		executedAt
	};
}
