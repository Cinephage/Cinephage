/**
 * Music Loudness Task
 *
 * One EBU R128 pass over every local track file that has not been analysed,
 * storing integrated LUFS, true peak and loudness range on `track_files`.
 * Playback turns those facts into ReplayGain 2.0 gains (-18 LUFS reference),
 * so the player can level tracks and show a Signal Path sheet without a
 * server-side transcode.
 */

import { createChildLogger } from '#lib/logging/index.js';
import type { TaskResult } from '../MonitoringScheduler.js';
import type { TaskExecutionContext } from '#lib/server/tasks/TaskExecutionContext.js';
import { analyzePendingLoudness } from '#lib/server/music/loudness.js';

const logger = createChildLogger({ module: 'MusicLoudnessTask', logDomain: 'monitoring' });

export async function executeMusicLoudnessTask(
	ctx: TaskExecutionContext | null
): Promise<TaskResult> {
	const executedAt = new Date();
	logger.info('[MusicLoudnessTask] Starting music loudness analysis');

	ctx?.checkCancelled();

	const summary = await analyzePendingLoudness({ checkCancelled: () => ctx?.checkCancelled() });

	logger.info({ ...summary }, '[MusicLoudnessTask] Music loudness analysis finished');

	return {
		taskType: 'music-loudness',
		itemsProcessed: summary.analyzed,
		itemsGrabbed: 0,
		errors: summary.failed,
		executedAt
	};
}
