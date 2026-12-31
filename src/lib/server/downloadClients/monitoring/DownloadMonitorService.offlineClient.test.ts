/**
 * A download client that is switched off is polled every 30 seconds. The poll
 * must report that once, not on every round.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestDb, destroyTestDb } from '../../../../test/db-helper';

const testDb = createTestDb();
const logged = vi.hoisted(() => ({
	info: vi.fn(),
	error: vi.fn(),
	warn: vi.fn(),
	debug: vi.fn()
}));

vi.mock('#lib/logging/index.js', async (importOriginal) => ({
	...(await importOriginal<typeof import('#lib/logging/index.js')>()),
	logger: logged,
	createChildLogger: () => logged
}));
vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	},
	get sqlite() {
		return testDb.sqlite;
	},
	initializeDatabase: vi.fn().mockResolvedValue(undefined)
}));

const getEnabledClients = vi.fn();
vi.mock('../DownloadClientManager', () => ({
	getDownloadClientManager: () => ({ getEnabledClients })
}));

const { getDownloadMonitor } = await import('./DownloadMonitorService');

const getDownloads = vi.fn();
const client = { id: 'qbit', name: 'qBittorrent', implementation: 'qbittorrent' };
const monitor = getDownloadMonitor();
const poll = () => (monitor as unknown as { pollClients(): Promise<void> }).pollClients();
const times = (log: ReturnType<typeof vi.fn>, message: string) =>
	log.mock.calls.filter((call) => call.includes(message)).length;

describe('a download client that cannot be reached', () => {
	beforeEach(async () => {
		getEnabledClients.mockResolvedValue([]);
		await poll();
		getEnabledClients.mockResolvedValue([{ client, instance: { getDownloads } }]);
		getDownloads.mockReset().mockRejectedValue(new Error('fetch failed'));
		vi.clearAllMocks();
	});
	afterAll(() => destroyTestDb(testDb));

	it('is reported once, and again after it came back', async () => {
		await poll();
		await poll();
		await poll();
		expect(times(logged.error, 'Failed to poll download client')).toBe(1);

		getDownloads.mockResolvedValue([]);
		await poll();
		await poll();
		expect(times(logged.info, 'Download client can be polled again')).toBe(1);

		getDownloads.mockRejectedValue(new Error('fetch failed'));
		await poll();
		expect(times(logged.error, 'Failed to poll download client')).toBe(2);
	});

	it('is not reported a second time by the orphan clean-up', async () => {
		await poll();
		await monitor.cleanupOrphanedDownloads(false);
		expect(times(logged.error, 'Failed to process client for orphan cleanup')).toBe(0);
	});

	it('is still reported by the orphan clean-up when the poll has not seen it', async () => {
		await monitor.cleanupOrphanedDownloads(false);
		expect(times(logged.error, 'Failed to process client for orphan cleanup')).toBe(1);
	});
});
