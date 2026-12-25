import { apiDelete, apiGet, apiPatch, apiPost, apiPut } from './client.js';
import type {
	CleanupCriteria,
	CleanupMatch,
	CleanupOverview,
	CleanupRule,
	CleanupRuleInput
} from '#lib/shared/cleanup.js';

const BASE = '/api/library/cleanup';

export function getCleanupOverview() {
	return apiGet<CleanupOverview>(BASE);
}

export async function previewCleanup(criteria: CleanupCriteria) {
	const { matches } = await apiPost<{ matches: CleanupMatch[] }>(`${BASE}/preview`, criteria);
	return matches;
}

export function createCleanupRule(rule: CleanupRuleInput) {
	return apiPost<{ rule: CleanupRule }>(`${BASE}/rules`, rule);
}

export function updateCleanupRule(id: string, rule: CleanupRuleInput) {
	return apiPut<{ rule: CleanupRule }>(`${BASE}/rules/${id}`, rule);
}

export function setCleanupRuleEnabled(id: string, enabled: boolean) {
	return apiPatch<{ rule: CleanupRule }>(`${BASE}/rules/${id}`, { enabled });
}

export function deleteCleanupRule(id: string) {
	return apiDelete<{ success: boolean }>(`${BASE}/rules/${id}`);
}

export function setCleanupKept(kind: 'movie' | 'series', mediaId: string, kept: boolean) {
	return apiPut<{ success: boolean }>(`${BASE}/keep`, { kind, mediaId, kept });
}

/** Applies the rules now instead of tonight. */
export function runCleanup() {
	return apiPost<{ success: boolean }>('/api/monitoring/search/library-cleanup');
}
