/**
 * Unified Tasks API
 *
 * GET /api/tasks - Returns all tasks with their current status
 */

import type { RequestHandler } from './$types';
import { getUnifiedTasks } from '#lib/server/tasks/UnifiedTaskStatus.js';

/**
 * GET /api/tasks
 *
 * Returns all unified tasks with their current status including:
 * - Task definitions (name, description, category, scheduled)
 * - Runtime status (lastRunTime, nextRunTime, intervalHours, isRunning, enabled)
 */
export const GET: RequestHandler = async () => {
	const tasks = await getUnifiedTasks();

	return Response.json({
		success: true,
		tasks
	});
};
