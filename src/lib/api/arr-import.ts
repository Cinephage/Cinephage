import { apiGet, apiPost } from './client.js';
import type {
	ArrConnection,
	ArrImportPreview,
	ArrImportRequest,
	ArrImportStatus
} from '#lib/shared/arr-import.js';

const BASE = '/api/arr-import';

export async function getArrImportStatus() {
	return (await apiGet<{ status: ArrImportStatus }>(BASE)).status;
}

export async function previewArrImport(connection: ArrConnection) {
	return (await apiPost<{ preview: ArrImportPreview }>(`${BASE}/preview`, connection)).preview;
}

export async function startArrImport(request: ArrImportRequest) {
	return (await apiPost<{ status: ArrImportStatus }>(BASE, request)).status;
}
