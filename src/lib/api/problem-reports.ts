import type { MediaReport, MediaReportKind } from '#lib/shared/media-reports.js';
import { apiDelete, apiGet, apiPatch, apiPost } from './client.js';

export async function listReports(closed = false) {
	return apiGet<{ reports: MediaReport[]; openCount: number }>(
		'/api/problem-reports',
		closed ? { closed: 'true' } : undefined
	);
}

export async function createReport(body: {
	mediaType: MediaReport['mediaType'];
	mediaId: string;
	seasonNumber?: number | null;
	episodeNumber?: number | null;
	kind: MediaReportKind;
	message?: string | null;
}) {
	return apiPost<{ report: MediaReport }>('/api/problem-reports', body);
}

export async function closeReport(
	id: string,
	body: { status: 'resolved' | 'dismissed'; answer?: string | null }
) {
	return apiPatch<{ report: MediaReport }>(`/api/problem-reports/${id}`, body);
}

export async function deleteReport(id: string) {
	return apiDelete<{ success: boolean }>(`/api/problem-reports/${id}`);
}
