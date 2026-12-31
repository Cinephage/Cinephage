/** Connects Cinephage to the programs the one-command installer started. */

import { getDownloadClientManager } from '#lib/server/downloadClients/DownloadClientManager.js';
import { getRootFolderService } from '#lib/server/downloadClients/RootFolderService.js';
import { getMediaBrowserManager } from '#lib/server/notifications/mediabrowser/index.js';
import type { ConnectionTestResult } from '#lib/types/downloadClient.js';
import type { SetupMediaServerError } from '#lib/setup/types.js';
import { setUpJellyfin } from './jellyfin-setup.js';
import { readStackFile, type StackFile } from './stack-file.js';

type StackDownloadClient = NonNullable<StackFile['downloadClient']>;
type StackMediaServer = NonNullable<StackFile['mediaServer']>;

/** Started beside Cinephage, so it may still be starting when the user gets here. */
const CONNECT_ATTEMPTS = 10;
const CONNECT_DELAY_MS = 2_000;

export async function isDownloadClientConnected(client: StackDownloadClient): Promise<boolean> {
	const clients = await getDownloadClientManager().getClients();
	return clients.some(
		(existing) =>
			existing.implementation === client.implementation &&
			existing.host === client.host &&
			existing.port === client.port
	);
}

export async function isMediaServerConnected(server: StackMediaServer): Promise<boolean> {
	const servers = await getMediaBrowserManager().getServers();
	return servers.some((existing) => existing.host === server.url.replace(/\/+$/, ''));
}

export async function connectStackDownloadClient({
	attempts = CONNECT_ATTEMPTS,
	delayMs = CONNECT_DELAY_MS
}: { attempts?: number; delayMs?: number } = {}): Promise<ConnectionTestResult> {
	const client = (await readStackFile())?.downloadClient;
	if (!client) return { success: false, error: 'No download client was installed with Cinephage' };
	if (await isDownloadClientConnected(client)) return { success: true };

	const manager = getDownloadClientManager();
	const { implementation, host, port, username, password } = client;

	let result: ConnectionTestResult = { success: false };
	for (let attempt = 1; attempt <= attempts; attempt++) {
		result = await manager.testClient({
			implementation,
			host,
			port,
			useSsl: false,
			urlBase: null,
			mountMode: null,
			username,
			password,
			// SABnzbd signs in with its key, which the installer stores as the password.
			apiKey: implementation === 'sabnzbd' ? password : undefined
		});
		if (result.success) break;
		if (attempt < attempts) await new Promise((resolve) => setTimeout(resolve, delayMs));
	}
	if (!result.success) return result;

	await manager.createClient({
		name: client.name,
		implementation,
		enabled: true,
		host,
		port,
		username,
		password,
		musicCategory: 'music',
		removeAfterImport: true,
		downloadPathLocal: client.downloadPathLocal,
		downloadPathRemote: client.downloadPathRemote
	});
	return result;
}

export async function connectStackMediaServer(): Promise<
	{ success: true } | { success: false; error: SetupMediaServerError; detail?: string }
> {
	const stack = await readStackFile();
	const server = stack?.mediaServer;
	if (!server || server.serverType !== 'jellyfin' || !server.username || !server.password) {
		return { success: false, error: 'failed', detail: 'Nothing here can be set up automatically' };
	}
	if (await isMediaServerConnected(server)) return { success: true };

	// Jellyfin only sees the shared media folder, not a folder picked elsewhere.
	const folders = (await getRootFolderService().getFolders()).filter((folder) =>
		folder.path.startsWith(`${stack.mediaRoot}/`)
	);
	const result = await setUpJellyfin({
		url: server.url,
		username: server.username,
		password: server.password,
		folders
	});
	if (!result.success) return result;

	const manager = getMediaBrowserManager();
	const { serverType, name, url: host } = server;
	const { apiKey } = result;
	const test = await manager.testServerConfig({ host, apiKey, serverType });
	if (!test.success) return { success: false, error: 'failed', detail: test.error };
	const created = await manager.createServer({ name, serverType, host, apiKey });
	await manager.recordTestResult(created.id, test);
	return { success: true };
}
