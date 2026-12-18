/**
 * Unified task list with runtime status.
 *
 * One builder shared by the Tasks page load and GET /api/tasks so the two
 * surfaces cannot drift: scheduled tasks take their status from
 * MonitoringScheduler, manual tasks from TaskHistoryService (library-scan
 * reads the scanner's live state).
 */

import {
	UNIFIED_TASK_DEFINITIONS,
	isScheduledTaskDefinition,
	type UnifiedTask
} from './UnifiedTaskRegistry.js';
import { monitoringScheduler } from '#lib/server/monitoring/MonitoringScheduler.js';
import { taskHistoryService } from './TaskHistoryService.js';
import { taskSettingsService } from './TaskSettingsService.js';
import { librarySchedulerService } from '#lib/server/library/index.js';

export async function getUnifiedTasks(): Promise<UnifiedTask[]> {
	const monitoringStatus = await monitoringScheduler.getStatus();

	return Promise.all(
		UNIFIED_TASK_DEFINITIONS.map(async (def) => {
			const settings = await taskSettingsService.getTaskSettings(def.id);
			const enabled = settings?.enabled ?? true;
			const scheduled = isScheduledTaskDefinition(def);

			if (scheduled) {
				const status = monitoringStatus.tasks[def.id as keyof typeof monitoringStatus.tasks];
				return {
					...def,
					scheduled,
					lastRunTime: status?.lastRunTime?.toISOString() ?? null,
					nextRunTime: status?.nextRunTime?.toISOString() ?? null,
					intervalHours:
						settings?.intervalHours ?? status?.intervalHours ?? def.defaultIntervalHours ?? null,
					isRunning: status?.isRunning ?? false,
					enabled
				};
			}

			const lastRun = await taskHistoryService.getLastRunForTask(def.id);
			let isRunning = taskHistoryService.isTaskRunning(def.id);
			if (def.id === 'library-scan') {
				const libStatus = await librarySchedulerService.getStatus();
				isRunning = libStatus.scanning;
			}

			return {
				...def,
				scheduled,
				lastRunTime: lastRun?.completedAt ?? lastRun?.startedAt ?? null,
				nextRunTime: null,
				intervalHours: null,
				isRunning,
				enabled
			};
		})
	);
}
