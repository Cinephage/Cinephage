import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { randomUUID } from 'node:crypto';

// `0` is treated as invalid by parsePositiveIntEnv (falls back to the 30s
// default), so use the smallest real positive value instead, paired with a
// tiny delay between calls in the tests below.
process.env.DOWNLOAD_CLIENT_FAILURES_BEFORE_FAILING = '2';
process.env.DOWNLOAD_CLIENT_FAILURE_INCREMENT_INTERVAL_MS = '1';

import { createTestDb, destroyTestDb, type TestDatabase } from '../../../test/db-helper.js';
import { downloadClients as downloadClientsTable } from '#lib/server/db/schema.js';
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

const { DownloadClientManager } = await import('./DownloadClientManager.js');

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

describe('DownloadClientManager music category', () => {
	const manager = new DownloadClientManager();
	const connection = {
		name: 'qBit',
		implementation: 'qbittorrent' as const,
		host: 'localhost',
		port: 8080
	};

	function storedMap(id: string) {
		return testDb.db
			.select({ categoryMap: downloadClientsTable.categoryMap })
			.from(downloadClientsTable)
			.where(eq(downloadClientsTable.id, id))
			.get()?.categoryMap;
	}

	beforeEach(() => {
		testDb.db.delete(downloadClientsTable).run();
	});

	it('writes the whole category map for a new client', async () => {
		const created = await manager.createClient({
			...connection,
			movieCategory: 'films',
			musicCategory: 'tunes'
		});

		expect(created.categoryMap).toEqual({ movie: 'films', tv: 'tv', music: 'tunes' });
	});

	it.each([undefined, null, ''])('gives a new client no music category for %j', async (value) => {
		const created = await manager.createClient({ ...connection, musicCategory: value });

		expect(storedMap(created.id)).toEqual({ movie: 'movies', tv: 'tv' });
	});

	it('sets, keeps in step, changes and clears the map on update', async () => {
		// A row as older versions left it: no map at all.
		const id = seedClient({ movieCategory: 'movies', tvCategory: 'tv' });

		await manager.updateClient(id, { musicCategory: 'tunes' });
		expect(storedMap(id)).toEqual({ movie: 'movies', tv: 'tv', music: 'tunes' });

		await manager.updateClient(id, { movieCategory: 'films' });
		expect(storedMap(id)).toEqual({ movie: 'films', tv: 'tv', music: 'tunes' });

		await manager.updateClient(id, { tvCategory: 'shows' });
		expect(storedMap(id)).toEqual({ movie: 'films', tv: 'shows', music: 'tunes' });

		await manager.updateClient(id, { musicCategory: 'audio' });
		expect(storedMap(id)).toEqual({ movie: 'films', tv: 'shows', music: 'audio' });

		for (const empty of [null, '']) {
			await manager.updateClient(id, { musicCategory: 'audio' });
			await manager.updateClient(id, { musicCategory: empty });
			expect(storedMap(id)).toEqual({ movie: 'films', tv: 'shows' });
		}
	});

	it('leaves the map alone on an update that names no category', async () => {
		const categoryMap = { movie: 'old', tv: 'tv', music: 'tunes' };
		const id = seedClient({ categoryMap });

		await manager.updateClient(id, { enabled: false });

		expect(storedMap(id)).toEqual(categoryMap);
	});

	it('gives a debrid client no category map', async () => {
		const created = await manager.createClient({
			name: 'TorBox',
			implementation: 'torbox',
			apiToken: 'token'
		});

		expect(storedMap(created.id)).toBeNull();
	});
});
