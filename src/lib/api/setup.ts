import type { SetupState } from '#lib/server/setup/setup-state.js';
import type {
	SetupCheck,
	SetupFolderKind,
	SetupFolderResult,
	SetupMediaServerError,
	SetupOverview
} from '#lib/setup/types.js';
import { apiGet, apiPost, apiPut } from './client.js';

export async function getSetupOverview(): Promise<SetupOverview> {
	return (await apiGet<{ overview: SetupOverview }>('/api/setup')).overview;
}

export async function updateSetupState(state: SetupState) {
	return apiPut('/api/setup', state);
}

export async function createSetupFolders(
	folders: Array<{ kind: SetupFolderKind; path: string }>
): Promise<SetupFolderResult[]> {
	return (await apiPost<{ results: SetupFolderResult[] }>('/api/setup/folders', { folders }))
		.results;
}

export async function connectInstalledDownloadClient() {
	return apiPost('/api/setup/download-client');
}

export async function connectInstalledMediaServer() {
	return apiPost<{ detail?: string }>('/api/setup/media-server') as Promise<{
		success: boolean;
		error?: SetupMediaServerError;
		detail?: string;
	}>;
}

export type MetadataKeyCheck = 'valid' | 'refused' | 'unreachable' | 'malformed';

export async function checkSetupMetadataKey(apiKey: string): Promise<MetadataKeyCheck> {
	return (await apiPost<{ result: MetadataKeyCheck }>('/api/setup/metadata', { apiKey })).result;
}

export async function getSetupChecks(): Promise<SetupCheck[]> {
	return (await apiGet<{ checks: SetupCheck[] }>('/api/setup/checks')).checks;
}
