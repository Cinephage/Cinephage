import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestDb, destroyTestDb } from '../../../test/db-helper';

const testDb = createTestDb();
const mocks = vi.hoisted(() => ({
	folders: [] as Array<{ path: string; accessible: boolean }>,
	clients: { getClients: vi.fn(), testClientById: vi.fn() },
	servers: { getServers: vi.fn(), testServer: vi.fn() }
}));

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	}
}));
vi.mock('#lib/server/downloadClients/DownloadClientManager.js', () => ({
	getDownloadClientManager: () => mocks.clients
}));
vi.mock('#lib/server/downloadClients/RootFolderService.js', () => ({
	getRootFolderService: () => ({ getFolders: async () => mocks.folders })
}));
vi.mock('#lib/server/notifications/mediabrowser/index.js', () => ({
	getMediaBrowserManager: () => mocks.servers
}));

const { runSetupChecks } = await import('./setup-checks.js');
const statuses = async () =>
	Object.fromEntries((await runSetupChecks()).map(({ id, status }) => [id, status]));

describe('runSetupChecks', () => {
	beforeEach(() => {
		mocks.folders = [];
		mocks.clients.getClients.mockResolvedValue([]);
		mocks.servers.getServers.mockResolvedValue([]);
	});
	afterAll(() => destroyTestDb(testDb));

	it('separates what is required from what is only useful', async () => {
		expect(await statuses()).toEqual({
			folders: 'error',
			downloads: 'warning',
			'media-server': 'warning',
			metadata: 'error',
			indexers: 'warning'
		});
	});

	it('finds a download folder Cinephage cannot see', async () => {
		const visible = await mkdtemp(join(tmpdir(), 'cinephage-downloads-'));
		mocks.folders = [{ path: '/data/media/movies', accessible: true }];
		const client = {
			id: 'a',
			name: 'NZBGet',
			enabled: true,
			downloadPathRemote: '/downloads',
			downloadPathLocal: visible
		};
		mocks.clients.getClients.mockResolvedValue([client]);
		mocks.clients.testClientById.mockResolvedValue({
			success: true,
			details: { savePath: '/downloads' }
		});
		expect(await statuses()).toMatchObject({ folders: 'ok', downloads: 'ok' });
		expect(await statuses()).not.toHaveProperty('downloads-folder');

		await rm(visible, { recursive: true });
		expect(await statuses()).toMatchObject({ downloads: 'ok', 'downloads-folder': 'error' });
	});
});
