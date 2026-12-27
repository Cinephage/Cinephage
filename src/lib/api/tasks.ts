import { apiPost, apiPut } from './client.js';

/** Response of PUT /api/tasks/:taskId/enabled. */
export interface TaskEnabledResponse {
	taskId: string;
	enabled: boolean;
}

/** Response of PUT /api/tasks/:taskId/interval. */
export interface TaskIntervalResponse {
	taskId: string;
	intervalHours: number;
}

/**
 * Response of POST /api/tasks/:taskId/run. Beyond historyId the endpoint
 * spreads the task endpoint's own arbitrary JSON result into the payload.
 */
export interface TaskRunResponse {
	historyId: string;
	[key: string]: unknown;
}

/** Response of POST /api/tasks/:taskId/cancel. */
export interface TaskCancelResponse {
	message: string;
}

export async function setTaskEnabled(taskId: string, enabled: boolean) {
	return apiPut<TaskEnabledResponse>(`/api/tasks/${taskId}/enabled`, { enabled });
}

export async function setTaskInterval(taskId: string, intervalHours: number) {
	return apiPut<TaskIntervalResponse>(`/api/tasks/${taskId}/interval`, { intervalHours });
}

export async function runTask(taskId: string) {
	return apiPost<TaskRunResponse>(`/api/tasks/${taskId}/run`);
}

export async function cancelTask(taskId: string) {
	return apiPost<TaskCancelResponse>(`/api/tasks/${taskId}/cancel`);
}
