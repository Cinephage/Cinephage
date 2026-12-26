/** Everything the setup assistant's page needs to draw itself. */

import { eq } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { settings } from '#lib/server/db/schema.js';
import { getDownloadClientManager } from '#lib/server/downloadClients/DownloadClientManager.js';
import { getMediaBrowserManager } from '#lib/server/notifications/mediabrowser/index.js';
import type { SetupOverview } from '#lib/setup/types.js';
import { suggestFolders } from './media-folders.js';
import { getSetupState } from './setup-state.js';
import { isDownloadClientConnected, isMediaServerConnected } from './stack-connect.js';
import { readStackFile } from './stack-file.js';

export async function getSetupOverview(): Promise<SetupOverview> {
	const [state, stack, folders, clients, servers, metadataKey] = await Promise.all([
		getSetupState(),
		readStackFile(),
		suggestFolders(),
		getDownloadClientManager().getClients(),
		getMediaBrowserManager().getServers(),
		db.query.settings.findFirst({
			where: eq(settings.key, 'tmdb_api_key'),
			columns: { key: true }
		})
	]);
	const client = stack?.downloadClient;
	const server = stack?.mediaServer;

	return {
		...state,
		folders,
		downloadClient: client
			? {
					id: client.implementation,
					name: client.name,
					webPort: client.webPort,
					connected: await isDownloadClientConnected(client)
				}
			: null,
		mediaServer: server
			? {
					id: server.serverType,
					name: server.name,
					webPort: server.webPort,
					connected: await isMediaServerConnected(server),
					// Plex needs the owner's plex.tv account and Emby its own wizard.
					automatic: server.serverType === 'jellyfin'
				}
			: null,
		connectedDownloadClients: clients.map(({ name }) => name),
		connectedMediaServers: servers.map(({ name }) => name),
		metadataConfigured: Boolean(metadataKey)
	};
}
