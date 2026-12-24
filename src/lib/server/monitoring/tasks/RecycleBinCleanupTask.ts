/**
 * Recycle Bin Cleanup Task
 *
 * Deletes what has been in the recycle bin for longer than the number of days
 * set in File Management. 0 days, the default, keeps everything.
 */

import { getFileManagementSettings } from '#lib/server/settings/file-management.js';
import { purgeAllRecycleBins } from '#lib/server/library/recycle-bin.js';
import type { TaskResult } from '../MonitoringScheduler.js';
import type { TaskExecutionContext } from '#lib/server/tasks/TaskExecutionContext.js';

export async function executeRecycleBinCleanupTask(
	ctx: TaskExecutionContext | null
): Promise<TaskResult> {
	const executedAt = new Date();
	const { recycleRetentionDays } = await getFileManagementSettings();

	const result =
		recycleRetentionDays > 0
			? await purgeAllRecycleBins({
					olderThanDays: recycleRetentionDays,
					checkCancelled: () => ctx?.checkCancelled()
				})
			: { files: 0, errors: 0 };

	return {
		taskType: 'recycle-bin-cleanup',
		itemsProcessed: result.files,
		itemsGrabbed: 0,
		errors: result.errors,
		executedAt
	};
}
