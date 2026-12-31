/** The last screen of the assistant: does what was set up really work? */

import { stat } from 'node:fs/promises';
import { and, eq } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { indexers, settings } from '#lib/server/db/schema.js';
import { getDownloadClientManager } from '#lib/server/downloadClients/DownloadClientManager.js';
import { mapClientPathToLocal } from '#lib/server/downloadClients/monitoring/PathMapping.js';
import { getRootFolderService } from '#lib/server/downloadClients/RootFolderService.js';
import { getMediaBrowserManager } from '#lib/server/notifications/mediabrowser/index.js';
import { decryptSettingValue } from '#lib/server/settings/secretSettings.js';
import type { SetupCheck } from '#lib/setup/types.js';
import { checkMetadataKey } from './metadata-key.js';

async function checkFolders(): Promise<SetupCheck[]> {
	const folders = await getRootFolderService().getFolders();
	if (folders.length === 0) return [{ id: 'folders', status: 'error', step: 'folders' }];
	const broken = folders.filter((folder) => !folder.accessible);
	if (broken.length === 0) return [{ id: 'folders', status: 'ok', step: 'folders' }];
	return broken.map(({ path }) => ({
		id: 'folders',
		status: 'error',
		step: 'folders',
		subject: path
	}));
}

async function exists(path: string): Promise<boolean> {
	try {
		await stat(path);
		return true;
	} catch {
		return false;
	}
}

async function checkDownloads(): Promise<SetupCheck[]> {
	const manager = getDownloadClientManager();
	const clients = (await manager.getClients()).filter((client) => client.enabled);
	if (clients.length === 0) return [{ id: 'downloads', status: 'warning', step: 'downloads' }];

	const checks = await Promise.all(
		clients.map(async (client): Promise<SetupCheck[]> => {
			const result = await manager.testClientById(client.id);
			const subject = client.name;
			if (!result.success) {
				return [
					{ id: 'downloads', status: 'error', step: 'downloads', subject, detail: result.error }
				];
			}
			const connected: SetupCheck = { id: 'downloads', status: 'ok', step: 'downloads', subject };
			// A program can answer and still write where Cinephage cannot look:
			// that is what leaves finished downloads out of the library.
			const savePath = result.details?.savePath;
			if (!savePath?.startsWith('/')) return [connected];
			const local = mapClientPathToLocal(
				savePath,
				client.downloadPathLocal ?? null,
				client.downloadPathRemote ?? null
			);
			if (await exists(local)) return [connected];
			return [
				connected,
				{ id: 'downloads-folder', status: 'error', step: 'downloads', subject, detail: local }
			];
		})
	);
	return checks.flat();
}

async function checkMediaServers(): Promise<SetupCheck[]> {
	const manager = getMediaBrowserManager();
	const servers = (await manager.getServers()).filter((server) => server.enabled);
	if (servers.length === 0) {
		return [{ id: 'media-server', status: 'warning', step: 'media-server' }];
	}
	return Promise.all(
		servers.map(async (server): Promise<SetupCheck> => {
			const result = await manager.testServer(server.id);
			const check = { id: 'media-server', step: 'media-server', subject: server.name } as const;
			return result.success
				? { ...check, status: 'ok' }
				: { ...check, status: 'error', detail: result.error };
		})
	);
}

async function checkMetadata(): Promise<SetupCheck[]> {
	const row = await db.query.settings.findFirst({ where: eq(settings.key, 'tmdb_api_key') });
	const apiKey = decryptSettingValue('tmdb_api_key', row?.value);
	const check = { id: 'metadata', step: 'metadata' } as const;
	if (!apiKey) return [{ ...check, status: 'error' }];
	const result = await checkMetadataKey(apiKey);
	if (result === 'valid') return [{ ...check, status: 'ok' }];
	return [{ ...check, status: 'error', detail: result }];
}

async function checkIndexers(): Promise<SetupCheck[]> {
	const own = await db.query.indexers.findFirst({
		where: and(eq(indexers.isBuiltIn, false), eq(indexers.enabled, true)),
		columns: { id: true }
	});
	return [{ id: 'indexers', status: own ? 'ok' : 'warning', step: 'indexers' }];
}

export async function runSetupChecks(): Promise<SetupCheck[]> {
	const checks = await Promise.all([
		checkFolders(),
		checkDownloads(),
		checkMediaServers(),
		checkMetadata(),
		checkIndexers()
	]);
	return checks.flat();
}
