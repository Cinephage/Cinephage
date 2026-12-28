import { beforeEach, describe, expect, it, vi } from 'vitest';
import { clearTestDb, createTestDb } from '../../../../test/db-helper';
import { downloadClients, downloadHistory, downloadQueue } from '#lib/server/db/schema.js';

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

const { getDownloadMonitor } = await import('./DownloadMonitorService');
const { getDownloadClientManager } = await import('../DownloadClientManager');

beforeEach(() => {
	clearTestDb(testDb);
	testDb.db
		.insert(downloadClients)
		.values({ id: 'client', name: 'qbt', implementation: 'qbittorrent', host: 'x', port: 1 })
		.run();
	vi.spyOn(getDownloadClientManager(), 'getEnabledClients').mockResolvedValue([
		{
			client: { id: 'client', name: 'qbt' },
			instance: {
				getDownloads: async () => [{ hash: 'hash', name: 'Release', progress: 1, size: 1 }]
			}
		}
	] as never);
});

const addFailure = (grabbedAt: string | null) =>
	testDb.db
		.insert(downloadHistory)
		.values({
			downloadId: 'hash',
			title: 'Release',
			status: 'failed',
			protocol: 'torrent',
			grabbedAt
		})
		.run();

describe('relinkOrphanedDownloads', () => {
	it('links a failed grab again that the client still has', async () => {
		addFailure('2026-01-01T00:00:00.000Z');
		await getDownloadMonitor().relinkOrphanedDownloads();
		expect(testDb.db.select().from(downloadQueue).all()).toHaveLength(1);
	});

	it('leaves an imported release alone that was marked as failed later', async () => {
		addFailure(null);
		const { skipped } = await getDownloadMonitor().relinkOrphanedDownloads();
		expect(skipped).toMatchObject([{ hash: 'hash', reason: 'no_history_match' }]);
		expect(testDb.db.select().from(downloadQueue).all()).toHaveLength(0);
	});
});
