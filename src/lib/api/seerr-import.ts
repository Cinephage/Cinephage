import { apiPost } from './client.js';
import type { SeerrImportReport } from '#lib/shared/seerr-import.js';

const BASE = '/api/seerr-import';

export async function previewSeerrImport(file: string) {
	return (await apiPost<{ report: SeerrImportReport }>(`${BASE}/preview`, { file })).report;
}

export async function applySeerrImport(file: string) {
	return (await apiPost<{ report: SeerrImportReport }>(BASE, { file })).report;
}
