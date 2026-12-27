/**
 * Removing a queue item of an aria2 download through the real route and client.
 * aria2 stops a download in the background, so the client has to wait for it,
 * and the route does not wait long.
 */
import { describe, it, expect, afterAll, afterEach, vi } from 'vitest';
import { api } from '../../../../test/api-helper';
import { ARIA2_HASH, fakeAria2, torrentEntry } from '../../../../test/aria2-fake';
import { createTestDb, destroyTestDb } from '../../../../test/db-helper';
import { downloadClients, downloadQueue, downloadQueueTombstones } from '#lib/server/db/schema.js';
import { Aria2Client } from '#lib/server/downloadClients/aria2/Aria2Client.js';

const testDb = createTestDb();

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	},
	get sqlite() {
		return testDb.sqlite;
	},
	initializeDatabase: vi.fn().mockResolvedValue(undefined)
}));

const instance = new Aria2Client({ host: 'localhost', port: 6800, useSsl: false });
vi.mock('#lib/server/downloadClients/DownloadClientManager.js', () => ({
	getDownloadClientManager: () => ({ getClientInstance: async () => instance })
}));

const { DELETE } = await import('./+server');

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});
afterAll(() => destroyTestDb(testDb));

describe('DELETE /api/queue/[id] with aria2', () => {
	it('confirms the removal within its time when a tracker does not answer', async () => {
		await testDb.db.insert(downloadClients).values({
			id: 'client-1',
			name: 'aria2',
			implementation: 'aria2',
			host: 'localhost',
			port: 6800
		});
		await testDb.db.insert(downloadQueue).values({
			id: 'row-1',
			downloadClientId: 'client-1',
			downloadId: ARIA2_HASH,
			infoHash: ARIA2_HASH,
			title: 'Example.Show.S01.1080p.WEB-GROUP',
			protocol: 'torrent',
			status: 'downloading',
			addedAt: new Date().toISOString()
		});
		const aria2 = fakeAria2([torrentEntry({}, { done: 98304 })], { silentTracker: true });
		vi.stubGlobal('fetch', vi.fn(aria2.fetch));
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

		const response = api.delete(DELETE, undefined, {
			params: { id: 'row-1' },
			url: 'http://localhost/api/queue/row-1'
		});
		await vi.advanceTimersByTimeAsync(15_000);

		expect((await response).status).toBe(200);
		// A tombstone is what the route leaves when it gave up on the client.
		expect(await testDb.db.select().from(downloadQueueTombstones)).toEqual([]);
		expect(aria2.gids()).toEqual([]);
	});
});
