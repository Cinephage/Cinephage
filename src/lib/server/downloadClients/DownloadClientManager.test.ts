import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { randomUUID } from 'node:crypto';

// `0` is treated as invalid by parsePositiveIntEnv (falls back to the 30s
// default), so use the smallest real positive value instead, paired with a
// tiny delay between calls in the tests below.
process.env.DOWNLOAD_CLIENT_FAILURES_BEFORE_FAILING = '2';
process.env.DOWNLOAD_CLIENT_FAILURE_INCREMENT_INTERVAL_MS = '1';

import { createTestDb, destroyTestDb, type TestDatabase } from '../../../test/db-helper.js';
import {
	downloadClients as downloadClientsTable,
	downloadQueue,
	movies,
	rootFolders
} from '#lib/server/db/schema.js';
import { eq } from 'drizzle-orm';

const testDb: TestDatabase = createTestDb();

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	},
	get sqlite() {
		return testDb.sqlite;
	},
	initializeDatabase: vi.fn().mockResolvedValue(undefined)
}));

vi.mock('#lib/logging/index.js', () => ({
	logger: {
		info: vi.fn(),
		error: vi.fn(),
		warn: vi.fn(),
		debug: vi.fn(),
		child: vi.fn().mockReturnThis()
	},
	createChildLogger: vi.fn(() => ({
		info: vi.fn(),
		error: vi.fn(),
		warn: vi.fn(),
		debug: vi.fn(),
		child: vi.fn().mockReturnThis()
	}))
}));

const publishHealthIssue = vi.fn();
vi.mock('#lib/server/notifications/core/app-events.js', () => ({
	publishHealthIssue: (...args: unknown[]) => publishHealthIssue(...args)
}));

const { DownloadClientManager, mediaFoldersOf } = await import('./DownloadClientManager.js');
const { acquisitionService } = await import('#lib/server/acquisition/AcquisitionService.js');

afterAll(() => {
	destroyTestDb(testDb);
});

function seedClient(overrides: Partial<typeof downloadClientsTable.$inferInsert> = {}): string {
	const id = randomUUID();
	testDb.db
		.insert(downloadClientsTable)
		.values({
			id,
			name: 'Test Client',
			implementation: 'qbittorrent',
			host: '10.0.0.1',
			port: 8080,
			...overrides
		})
		.run();
	return id;
}

type ManagerPrivate = {
	recordHealthSuccess(id: string): Promise<void>;
	recordHealthFailure(id: string, message: string): Promise<void>;
};

describe('DownloadClientManager health_issue notification', () => {
	let manager: ManagerPrivate;

	beforeAll(() => {
		manager = new DownloadClientManager() as unknown as ManagerPrivate;
	});

	beforeEach(() => {
		testDb.db.delete(downloadClientsTable).run();
		publishHealthIssue.mockClear();
	});

	// The real failure-increment interval is time-gated (so a hammering caller
	// can't inflate consecutiveFailures); the env override above shrinks it to
	// 1ms, so tests just need to clear that floor between calls.
	const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

	it('notifies once when a client starts failing, not on every failure', async () => {
		const id = seedClient();

		await manager.recordHealthFailure(id, 'Connection refused');
		expect(publishHealthIssue).not.toHaveBeenCalled();

		await tick();
		await manager.recordHealthFailure(id, 'Connection refused');
		expect(publishHealthIssue).toHaveBeenCalledTimes(1);
		expect(publishHealthIssue).toHaveBeenCalledWith({
			source: 'download_client',
			name: 'Test Client',
			message: 'Connection refused'
		});

		// Still failing: no re-notify.
		await tick();
		await manager.recordHealthFailure(id, 'Connection refused');
		expect(publishHealthIssue).toHaveBeenCalledTimes(1);
	});

	it('re-arms only after the client fully recovers (success resets health to healthy)', async () => {
		const id = seedClient();

		await manager.recordHealthFailure(id, 'timeout');
		await tick();
		await manager.recordHealthFailure(id, 'timeout');
		expect(publishHealthIssue).toHaveBeenCalledTimes(1);

		await manager.recordHealthSuccess(id);
		await manager.recordHealthFailure(id, 'timeout');
		await tick();
		await manager.recordHealthFailure(id, 'timeout');
		expect(publishHealthIssue).toHaveBeenCalledTimes(2);
	});

	it('does not re-alert on restart when the persisted health was already failing', async () => {
		const id = seedClient({ health: 'failing', consecutiveFailures: 2 });

		// First observation since process start, seeded from the already-failing
		// persisted state: must not fire again for the same ongoing failure.
		await manager.recordHealthFailure(id, 'still down');
		expect(publishHealthIssue).not.toHaveBeenCalled();

		// A genuinely new failure after recovery still alerts normally.
		await manager.recordHealthSuccess(id);
		await manager.recordHealthFailure(id, 'down again');
		await tick();
		await manager.recordHealthFailure(id, 'down again');
		expect(publishHealthIssue).toHaveBeenCalledTimes(1);
	});

	it('persists health/consecutiveFailures/lastFailureMessage on the row', async () => {
		const id = seedClient();

		await manager.recordHealthFailure(id, 'boom');
		await tick();
		await manager.recordHealthFailure(id, 'boom');

		const [row] = await testDb.db
			.select()
			.from(downloadClientsTable)
			.where(eq(downloadClientsTable.id, id));
		expect(row?.health).toBe('failing');
		expect(row?.consecutiveFailures).toBe(2);
		expect(row?.lastFailureMessage).toBe('boom');

		await manager.recordHealthSuccess(id);
		const [afterSuccess] = await testDb.db
			.select()
			.from(downloadClientsTable)
			.where(eq(downloadClientsTable.id, id));
		expect(afterSuccess?.health).toBe('healthy');
		expect(afterSuccess?.consecutiveFailures).toBe(0);
	});
});

describe('DownloadClientManager.isProtocolUnavailable', () => {
	beforeEach(() => {
		testDb.db.delete(downloadClientsTable).run();
	});

	it('is about the client in charge of the protocol, tested when it failed lately', async () => {
		const manager = new DownloadClientManager();
		const test = vi.spyOn(manager, 'testClientById').mockResolvedValue({ success: true });

		const id = seedClient({ priority: 1 });
		seedClient({ priority: 2, health: 'failing' });
		expect(await manager.isProtocolUnavailable('torrent')).toBe(false);
		expect(test).not.toHaveBeenCalled();

		await (manager as unknown as ManagerPrivate).recordHealthFailure(id, 'connect ECONNREFUSED');
		expect(await manager.isProtocolUnavailable('torrent')).toBe(false);
		test.mockResolvedValue({ success: false, error: 'connect ECONNREFUSED' });
		expect(await manager.isProtocolUnavailable('torrent')).toBe(true);
		expect(test).toHaveBeenLastCalledWith(id);
	});

	it('counts a debrid service as a client for torrents', async () => {
		const manager = new DownloadClientManager();
		seedClient({ enabled: false });
		expect(await manager.isProtocolUnavailable('torrent')).toBe(true);

		seedClient({ implementation: 'realdebrid' });
		expect(await manager.isProtocolUnavailable('torrent')).toBe(false);
		expect(await manager.isProtocolUnavailable('usenet')).toBe(true);
	});
});

describe('mediaFoldersOf', () => {
	const client = { movieCategory: 'films', tvCategory: 'tv', musicCategory: 'music' };
	const addFolder = (values: { mediaType: string; readOnly?: boolean }) =>
		testDb.db
			.insert(rootFolders)
			.values({ id: randomUUID(), name: 'Folder', path: `/${randomUUID()}`, ...values })
			.run();

	beforeEach(() => {
		testDb.db.delete(rootFolders).run();
	});

	it('includes music only when there is a folder to import albums into', async () => {
		addFolder({ mediaType: 'movie' });
		addFolder({ mediaType: 'music', readOnly: true });
		expect((await mediaFoldersOf(client))?.categories).toEqual({ movie: 'films', tv: 'tv' });

		addFolder({ mediaType: 'music' });
		expect((await mediaFoldersOf(client))?.categories).toEqual({
			movie: 'films',
			tv: 'tv',
			music: 'music'
		});
	});

	it('leaves out what the client does not take, and albums without a category', async () => {
		addFolder({ mediaType: 'music' });
		expect(
			(await mediaFoldersOf({ ...client, allowMovies: false, musicCategory: '' }))?.categories
		).toEqual({ tv: 'tv' });
	});
});

describe('DownloadClientManager.deleteClient', () => {
	function download(clientId: string, tmdbId: number) {
		const movieId = randomUUID();
		const queueId = randomUUID();
		testDb.db
			.insert(movies)
			.values({ id: movieId, tmdbId, title: `Movie ${tmdbId}`, path: `Movie ${tmdbId}` })
			.run();
		testDb.db
			.insert(downloadQueue)
			.values({
				id: queueId,
				downloadClientId: clientId,
				downloadId: queueId,
				title: `Movie.${tmdbId}.1080p`,
				movieId,
				status: 'downloading'
			})
			.run();
		const reserve = () =>
			acquisitionService.createIntent({
				mediaType: 'movie',
				movieId,
				qualitySlot: 'single',
				protocol: 'torrent',
				identity: { kind: 'info_hash', value: randomUUID() },
				releaseTitle: `Movie.${tmdbId}.1080p`,
				source: 'manual',
				upgradeStatus: 'new'
			});
		const first = reserve();
		if (!first.ok) throw new Error('the slot should be free');
		acquisitionService.attachQueueId(first.intentId, queueId);
		return { queueId, reserve };
	}

	it('frees the titles its downloads held, and only those', async () => {
		const deleted = seedClient();
		const kept = seedClient();
		const gone = download(deleted, 9001);
		const active = download(kept, 9002);
		expect(gone.reserve().ok).toBe(false);

		await new DownloadClientManager().deleteClient(deleted);

		const queue = testDb.db.select({ id: downloadQueue.id }).from(downloadQueue).all();
		expect(queue).toEqual([{ id: active.queueId }]);
		expect(gone.reserve().ok).toBe(true);
		expect(active.reserve().ok).toBe(false);
	});

	it('deletes a client that has no download', async () => {
		const id = seedClient();
		await new DownloadClientManager().deleteClient(id);
		expect(
			testDb.db.select().from(downloadClientsTable).where(eq(downloadClientsTable.id, id)).all()
		).toEqual([]);
	});
});
