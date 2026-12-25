/**
 * Unified Tasks Page Server Load
 *
 * Loads all tasks (scheduled + manual) with their status and history.
 */

import type { PageServerLoad } from './$types';
import { UNIFIED_TASK_DEFINITIONS } from '#lib/server/tasks/UnifiedTaskRegistry.js';
import { getUnifiedTasks } from '#lib/server/tasks/UnifiedTaskStatus.js';
import { taskHistoryService } from '#lib/server/tasks/TaskHistoryService.js';
import type { TaskHistoryEntry } from '#lib/types/task.js';

export const load: PageServerLoad = async ({ depends }) => {
	depends('app:tasks');

	const tasks = await getUnifiedTasks();

	// Get recent history for all tasks (for initial expansion)
	const allTaskIds = UNIFIED_TASK_DEFINITIONS.map((t) => t.id);
	const historyMap = await taskHistoryService.getHistoryForTasks(allTaskIds, 5);

	// Convert Map to plain object for serialization
	const taskHistory: Record<string, TaskHistoryEntry[]> = {};
	for (const [taskId, entries] of historyMap) {
		taskHistory[taskId] = entries;
	}

	return {
		tasks,
		taskHistory
	};
};
