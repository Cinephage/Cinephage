/**
 * Generate Trickplay Previews Task
 *
 * Library-wide scrub-preview backfill run by the scheduler. Delegates to
 * `generateLibraryTrickplay`, which skips files whose preview manifest already
 * matches the current source and trickplay settings.
 */

import { createChildLogger } from '#lib/logging/index.js';
import type { TaskResult } from '../MonitoringScheduler.js';
import type { TaskExecutionContext } from '#lib/server/tasks/TaskExecutionContext.js';
import { TaskCancelledException } from '#lib/server/tasks/TaskCancelledException.js';
import { generateLibraryTrickplay } from '#lib/server/playback/trickplay-library.js';

const logger = createChildLogger({ module: 'TrickplayTask', logDomain: 'monitoring' });

export async function executeTrickplayGenerateTask(
	ctx: TaskExecutionContext | null
): Promise<TaskResult> {
	const executedAt = new Date();
	logger.info('[TrickplayTask] Starting scrub-preview generation');

	ctx?.checkCancelled();

	try {
		const result = await generateLibraryTrickplay({
			checkCancelled: () => ctx?.checkCancelled()
		});

		logger.info(
			{
				total: result.total,
				generated: result.generated,
				skipped: result.skipped,
				failed: result.failed
			},
			'[TrickplayTask] Scrub-preview generation finished'
		);

		return {
			taskType: 'generate-trickplay',
			itemsProcessed: result.total,
			itemsGrabbed: result.generated,
			errors: result.failed,
			executedAt
		};
	} catch (error) {
		if (TaskCancelledException.isTaskCancelled(error)) {
			logger.info('[TrickplayTask] Task cancelled');
		} else {
			logger.error({ err: error }, '[TrickplayTask] Scrub-preview generation failed');
		}
		throw error;
	}
}
