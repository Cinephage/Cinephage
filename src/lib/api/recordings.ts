import { apiDelete, apiGet, apiPost, apiPut } from './client.js';
import { withBase } from '#lib/paths.js';
import type {
	RecordingOverview,
	RecordingRequest,
	RecordingSettings
} from '#lib/shared/recordings.js';

const BASE = '/api/livetv/recordings';

export function getRecordings() {
	return apiGet<RecordingOverview>(BASE);
}

export function scheduleRecording(request: RecordingRequest) {
	return apiPost<RecordingOverview>(BASE, request);
}

export function stopRecording(id: string) {
	return apiPost<{ success: boolean }>(`${BASE}/${id}/stop`, {});
}

/** Cancels it when it is still to come, deletes its file when it is not. */
export function removeRecording(id: string) {
	return apiDelete<{ success: boolean }>(`${BASE}/${id}`);
}

export function removeRecordingRule(id: string) {
	return apiDelete<{ success: boolean }>(`${BASE}/rules/${id}`);
}

export function saveRecordingSettings(settings: RecordingSettings) {
	return apiPut<{ success: boolean }>(`${BASE}/settings`, settings);
}

export function recordingFileUrl(id: string) {
	return withBase(`${BASE}/${id}/file`);
}
