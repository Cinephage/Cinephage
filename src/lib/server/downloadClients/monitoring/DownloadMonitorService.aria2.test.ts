/**
 * The real monitor with the real aria2 client: only the RPC endpoint is
 * faked, with answers in the shape aria2 1.37.0 sends.
 */
import { describe, it, expect, afterAll, afterEach, beforeEach, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { createTestDb, destroyTestDb, clearTestDb } from '../../../../test/db-helper';
import {
	ARIA2_HASH,
	fakeAria2,
	finishedMetadataEntry,
	httpEntry,
	metadataEntry,
	torrentEntry,
	type Aria2Entry
} from '../../../../test/aria2-fake';
import { downloadClients, downloadQueue } from '#lib/server/db/schema.js';
import type { DownloadClient } from '#lib/types/downloadClient.js';
import { Aria2Client } from '../aria2/Aria2Client';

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

const requestImport = vi.fn().mockResolvedValue({ status: 'queued' });
vi.mock('../import', () => ({
	importService: { requestImport }
}));

let enabledClients: { client: DownloadClient; instance: Aria2Client }[] = [];
vi.mock('../DownloadClientManager', () => ({
	getDownloadClientManager: () => ({
		getEnabledClients: async () => enabledClients,
		getClientInstance: async () => enabledClients[0]?.instance
	})
}));

const { getDownloadMonitor } = await import('./DownloadMonitorService');

const CLIENT_ID = randomUUID();
const FOLDER = 'Example.Show.S01.1080p.WEB-GROUP';

const client: DownloadClient = {
	id: CLIENT_ID,
	name: 'aria2',
	implementation: 'aria2',
	enabled: true,
	host: 'localhost',
	port: 6800,
	useSsl: false,
	hasPassword: false,
	hasApiToken: false,
	removeAfterImport: true,
	allowMovies: true,
	allowTv: true,
	allowMusic: true,
	movieCategory: 'movies',
	tvCategory: 'tv',
	recentPriority: 'normal',
	olderPriority: 'normal',
	initialState: 'start',
	downloadPathLocal: '/data/downloads',
	downloadPathRemote: '/downloads',
	priority: 1
};

function connect(entries: Aria2Entry[], options?: { silentTracker: boolean }) {
	const aria2 = fakeAria2(entries, options);
	vi.stubGlobal('fetch', vi.fn(aria2.fetch));
	const instance = new Aria2Client({ host: 'localhost', port: 6800, useSsl: false });
	enabledClients = [{ client, instance }];
	return { aria2, instance };
}

/** A queue row as the grab of a torrent stores it: identified by the info hash. */
async function insertRow(overrides: Partial<typeof downloadQueue.$inferInsert> = {}) {
	const id = randomUUID();
	await testDb.db.insert(downloadQueue).values({
		id,
		downloadClientId: CLIENT_ID,
		downloadId: ARIA2_HASH,
		infoHash: ARIA2_HASH,
		title: FOLDER,
		protocol: 'torrent',
		status: 'queued',
		addedAt: new Date(Date.now() - 60 * 60_000).toISOString(),
		...overrides
	});
	return id;
}

async function getRow(id: string) {
	const [row] = await testDb.db.select().from(downloadQueue).where(eq(downloadQueue.id, id));
	return row;
}

async function poll(entries: Aria2Entry[], id: string) {
	const { instance } = connect(entries);
	// @ts-expect-error - exercising the private poll directly
	await getDownloadMonitor().pollClient(client, instance, [await getRow(id)]);
	return getRow(id);
}

beforeEach(async () => {
	clearTestDb(testDb);
	requestImport.mockClear();
	await testDb.db.insert(downloadClients).values({
		id: CLIENT_ID,
		name: 'aria2',
		implementation: 'aria2',
		host: 'localhost',
		port: 6800
	});
});

afterEach(() => vi.unstubAllGlobals());
afterAll(() => destroyTestDb(testDb));

describe('download monitor with aria2', () => {
	it('matches the row of a torrent and hands its folder to the import', async () => {
		const id = await insertRow();

		const row = await poll([torrentEntry()], id);

		expect(row).toMatchObject({
			status: 'completed',
			progress: '1',
			outputPath: `/data/downloads/${FOLDER}`
		});
		expect(requestImport).toHaveBeenCalledWith(id);
	});

	it('follows a magnet from the metadata step to the real download', async () => {
		const id = await insertRow();

		const waiting = await poll([metadataEntry()], id);
		expect(waiting).toMatchObject({ status: 'stalled', outputPath: null });
		expect(requestImport).not.toHaveBeenCalled();

		const real = torrentEntry({ gid: '5ef75417d83f75a4' });
		const done = await poll([real, finishedMetadataEntry('5ef75417d83f75a4')], id);
		expect(done).toMatchObject({ status: 'completed', outputPath: `/data/downloads/${FOLDER}` });
	});

	it('does not import a download that was removed before it finished', async () => {
		const id = await insertRow({ status: 'downloading' });

		const row = await poll([torrentEntry({ status: 'removed' }, { done: 98304 })], id);

		expect(row.status).toBe('awaiting');
		expect(requestImport).not.toHaveBeenCalled();
	});

	it('removes an imported torrent only once aria2 has completed it', async () => {
		const id = await insertRow({ status: 'imported' });
		const remove = () =>
			// @ts-expect-error - exercising the private step directly
			getDownloadMonitor().removeCompletedDownloads(enabledClients);

		const seeding = connect([torrentEntry()]);
		await remove();
		expect(seeding.aria2.calls).toEqual([]);
		expect(await getRow(id)).toBeDefined();

		const complete = connect([torrentEntry({ status: 'complete' })]);
		await remove();
		expect(complete.aria2.gids()).toEqual([]);
		expect(await getRow(id)).toBeUndefined();
	});

	it('keeps a row failed after removing a download a silent tracker holds up', async () => {
		const id = await insertRow({ status: 'stalled' });
		const { aria2, instance } = connect([torrentEntry({}, { done: 98304 })], {
			silentTracker: true
		});
		const poll = async () =>
			// @ts-expect-error - exercising the private poll directly
			getDownloadMonitor().pollClient(client, instance, [await getRow(id)]);
		// A poll of its own while the removal still waits for aria2.
		let polledMeanwhile = false;
		vi.stubGlobal(
			'fetch',
			vi.fn(async (url: string, init?: RequestInit) => {
				if (!polledMeanwhile && String(init?.body).includes('removeDownloadResult')) {
					polledMeanwhile = true;
					await poll();
				}
				return aria2.fetch(url, init);
			})
		);

		expect(await getDownloadMonitor().failBlocklistAndSearch(id)).toBe(true);
		await poll();

		expect(polledMeanwhile).toBe(true);
		expect((await getRow(id)).status).toBe('failed');
	});

	it('leaves downloads it did not add alone in the orphan clean-up', async () => {
		const { aria2 } = connect([torrentEntry({ status: 'complete' }), httpEntry()]);

		const result = await getDownloadMonitor().cleanupOrphanedDownloads();

		expect(result.removed).toEqual([]);
		expect(aria2.calls).toEqual([]);
	});
});
