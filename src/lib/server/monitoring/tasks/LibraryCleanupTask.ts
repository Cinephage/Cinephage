/**
 * Library Cleanup Task
 *
 * Applies the cleanup rules of the library settings: announces what they match,
 * and deletes what was announced long enough ago. There is no rule by default.
 */

import { getCleanupService } from '#lib/server/cleanup/CleanupService.js';
import type { TaskResult } from '../MonitoringScheduler.js';
import type { TaskExecutionContext } from '#lib/server/tasks/TaskExecutionContext.js';

export async function executeLibraryCleanupTask(
	ctx: TaskExecutionContext | null
): Promise<TaskResult> {
	const executedAt = new Date();
	const { deleted, errors } = await getCleanupService().run(() => ctx?.checkCancelled());
	return {
		taskType: 'library-cleanup',
		itemsProcessed: deleted,
		itemsGrabbed: 0,
		errors,
		executedAt
	};
}
