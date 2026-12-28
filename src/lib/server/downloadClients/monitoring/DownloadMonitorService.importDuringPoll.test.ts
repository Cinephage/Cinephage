/**
 * A poll reads its rows before it asks the client, so an import or the user can
 * write a row between that read and the poll's own write. Here they act while
 * the client is being asked, with the REAL DownloadMonitorService.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { createTestDb, destroyTestDb, clearTestDb } from '../../../../test/db-helper';
import {
	albums,
	artists,
	downloadClients,
	downloadHistory,
	downloadQueue,
	mediaItems,
	rootFolders
} from '#lib/server/db/schema.js';
import type { DownloadClient } from '#lib/types/downloadClient.js';
import type { DownloadInfo, IDownloadClient } from '../core/interfaces';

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

// Pause and resume reach for the client
vi.mock('../DownloadClientManager', () => ({
	getDownloadClientManager: () => ({
		getClientInstance: async () => ({
			pauseDownload: async () => {},
			resumeDownload: async () => {}
		})
	})
}));

const { getDownloadMonitor } = await import('./DownloadMonitorService');
const { musicImportService } = await import('#lib/server/music/MusicImportService.js');
const { RELEASE_FAULT_PREFIX } = await import('../import/release-fault.js');

const CLIENT_ID = randomUUID();
let baseDir: string;

function makeClient(): DownloadClient {
	return {
		id: CLIENT_ID,
		name: 'client',
		implementation: 'qbittorrent',
		downloadPathLocal: join(baseDir, 'complete')
	} as DownloadClient;
}

async function insertRow(overrides: Partial<typeof downloadQueue.$inferInsert> = {}) {
	const id = randomUUID();
	const hourAgo = new Date(Date.now() - 3_600_000).toISOString();
	await testDb.db.insert(downloadQueue).values({
		id,
		downloadClientId: CLIENT_ID,
		downloadId: `hash-${id}`,
		title: 'Example.Release',
		protocol: 'torrent',
		status: 'completed',
		progress: '1',
		addedAt: hourAgo,
		completedAt: hourAgo,
		...overrides
	});
	return getRow(id);
}

async function getRow(id: string) {
	const [row] = await testDb.db.select().from(downloadQueue).where(eq(downloadQueue.id, id));
	return row;
}

function reported(
	row: typeof downloadQueue.$inferSelect,
	overrides: Partial<DownloadInfo> = {}
): DownloadInfo {
	return {
		id: row.downloadId,
		hash: row.downloadId,
		name: row.title,
		status: 'completed',
		progress: 1,
		size: 1_000,
		downloadSpeed: 0,
		uploadSpeed: 0,
		savePath: join(baseDir, 'complete'),
		...overrides
	} as DownloadInfo;
}

/** A movie that left the client this long ago is past every grace period. */
const LONG_AGO = () => new Date(Date.now() - 36_000_000).toISOString();

const failForGood = (id: string) =>
	getDownloadMonitor().markFailed(id, 'Dangerous file in download', { terminalImport: true });

/** One poll of `row` as it was read; `meanwhile` runs while the client answers. */
async function poll(
	row: typeof downloadQueue.$inferSelect,
	downloads: DownloadInfo[],
	meanwhile: () => Promise<unknown> = async () => {}
) {
	const instance = {
		getDownloads: async () => {
			await meanwhile();
			return downloads;
		},
		getDownload: async () => null
	} as unknown as IDownloadClient;
	await pollWith(instance, row);
}

async function pollWith(instance: IDownloadClient, row: typeof downloadQueue.$inferSelect) {
	await (
		getDownloadMonitor() as unknown as {
			pollClient(
				client: DownloadClient,
				instance: IDownloadClient,
				rows: (typeof downloadQueue.$inferSelect)[]
			): Promise<number>;
		}
	).pollClient(makeClient(), instance, [row]);
}

beforeAll(async () => {
	baseDir = await mkdtemp(join(tmpdir(), 'import-during-poll-'));
	await mkdir(join(baseDir, 'complete'), { recursive: true });
});

afterAll(async () => {
	destroyTestDb(testDb);
	await rm(baseDir, { recursive: true, force: true });
});

beforeEach(async () => {
	clearTestDb(testDb);
	await testDb.db.delete(downloadHistory);
	requestImport.mockClear();
	await testDb.db.insert(downloadClients).values({
		id: CLIENT_ID,
		name: 'client',
		implementation: 'qbittorrent',
		host: 'localhost',
		port: 8080,
		downloadPathLocal: join(baseDir, 'complete')
	});
});

describe('an import that writes a row while the poll asks the client', () => {
	it('keeps a finished import of a torrent that has started to seed', async () => {
		const row = await insertRow();

		await poll(row, [reported(row, { status: 'seeding' })], () =>
			getDownloadMonitor().markImported(row.id, '/library/Example', 'torrent')
		);

		expect(await getRow(row.id)).toMatchObject({
			status: 'seeding-imported',
			importedPath: '/library/Example'
		});
	});

	it('keeps a finished import of a row the poll read as importing', async () => {
		const row = await insertRow({ protocol: 'usenet', status: 'importing' });

		await poll(row, [reported(row)], () =>
			getDownloadMonitor().markImported(row.id, '/library/Example', 'usenet')
		);

		expect((await getRow(row.id)).status).toBe('imported');
	});

	it('keeps the failure and its reason of a row the poll read as importing', async () => {
		const row = await insertRow({ protocol: 'usenet', status: 'importing', importAttempts: 1 });

		await poll(row, [reported(row)], () =>
			getDownloadMonitor().markFailed(row.id, 'No video files found in download')
		);

		expect(await getRow(row.id)).toMatchObject({
			status: 'failed',
			errorMessage: 'No video files found in download'
		});
	});

	it('keeps a retried import of a failed usenet download the client no longer lists', async () => {
		const outputPath = join(baseDir, 'complete', 'Example.Release');
		await mkdir(outputPath, { recursive: true });
		const row = await insertRow({ protocol: 'usenet', status: 'failed', outputPath });

		await poll(row, [], () =>
			getDownloadMonitor().markImported(row.id, '/library/Example', 'usenet')
		);

		expect((await getRow(row.id)).status).toBe('imported');
		expect(requestImport).not.toHaveBeenCalled();
	});

	it('does not import an album a second time', async () => {
		const job = join(baseDir, 'complete', 'Example.Album');
		await mkdir(job, { recursive: true });
		await writeFile(join(job, '01 - One.flac'), Buffer.alloc(100 * 1024, 1));
		await testDb.db
			.insert(rootFolders)
			.values({ id: 'root-1', name: 'Music', path: join(baseDir, 'music'), mediaType: 'music' });
		await testDb.db.insert(mediaItems).values({ id: 'item-1', kind: 'album', title: 'Example' });
		await testDb.db.insert(artists).values({ id: 'artist-1', name: 'Example Artist' });
		await testDb.db.insert(albums).values({
			id: 'album-1',
			mediaItemId: 'item-1',
			artistId: 'artist-1',
			title: 'Example Album',
			rootFolderId: 'root-1'
		});
		const row = await insertRow({ outputPath: job, mediaItemId: 'item-1' });
		const imports = vi.spyOn(musicImportService, 'importFromQueue');

		await poll(row, [reported(row, { status: 'seeding', contentPath: job })], () =>
			musicImportService.importFromQueue(row.id)
		);
		// The poll does not wait for an import it asks for
		await Promise.all(imports.mock.results.map((result) => result.value));

		expect((await getRow(row.id)).status).toBe('imported');
		const results = await Promise.all(imports.mock.results.map((result) => result.value));
		expect(results.filter((result) => result.filesImported > 0)).toHaveLength(1);
		imports.mockRestore();
	});
});

describe('a row that moved on while the poll asked the client', () => {
	it('asks for no import of a paused row whose folder the poll could not store', async () => {
		const row = await insertRow({
			protocol: 'usenet',
			status: 'downloading',
			progress: '0.9',
			completedAt: null
		});
		const download = reported(row, { contentPath: join(baseDir, 'complete', 'Example.Release') });

		await poll(row, [download], () => getDownloadMonitor().pauseDownload(row.id));

		expect((await getRow(row.id)).status).toBe('paused');
		expect(requestImport).not.toHaveBeenCalled();
	});

	it('imports a torrent paused during a poll once it is resumed', async () => {
		const row = await insertRow({ status: 'downloading', progress: '0.9', completedAt: null });
		await poll(row, [reported(row)], () => getDownloadMonitor().pauseDownload(row.id));
		expect(requestImport).not.toHaveBeenCalled();

		await getDownloadMonitor().resumeDownload(row.id);
		await poll(await getRow(row.id), [reported(row)]);

		expect(requestImport).toHaveBeenCalledWith(row.id);
	});

	it.each(['completed', 'seeding'] as const)(
		'does not import again what failed for good, with the client saying %s',
		async (status) => {
			const row = await insertRow();

			await poll(row, [reported(row, { status })], () => failForGood(row.id));

			expect((await getRow(row.id)).status).toBe('failed');
			expect(requestImport).not.toHaveBeenCalled();
		}
	);

	it('keeps the reason and history of a failed row that fails again for good', async () => {
		const row = await insertRow({ protocol: 'usenet' });
		await getDownloadMonitor().markFailed(row.id, 'No video files found in download');
		const failed = await getRow(row.id);

		await poll(failed, [reported(row)], () => failForGood(row.id));

		expect(await getRow(row.id)).toMatchObject({
			status: 'failed',
			errorMessage: 'Dangerous file in download'
		});
		expect(await testDb.db.select().from(downloadHistory)).toHaveLength(1);
		expect(requestImport).not.toHaveBeenCalled();
	});

	it('keeps a second failure of a usenet download the client no longer lists', async () => {
		const outputPath = join(baseDir, 'complete', 'Example.Release');
		await mkdir(outputPath, { recursive: true });
		const row = await insertRow({ protocol: 'usenet', status: 'failed', outputPath });

		await poll(row, [], () => failForGood(row.id));

		expect(await getRow(row.id)).toMatchObject({
			status: 'failed',
			errorMessage: 'Dangerous file in download'
		});
		expect(requestImport).not.toHaveBeenCalled();
	});

	it('keeps a failure of a usenet download that left the client while still downloading', async () => {
		const outputPath = join(baseDir, 'complete', 'Example.Release');
		await mkdir(outputPath, { recursive: true });
		const row = await insertRow({
			protocol: 'usenet',
			status: 'downloading',
			addedAt: LONG_AGO(),
			outputPath
		});

		await poll(row, [], () =>
			getDownloadMonitor().markFailed(row.id, 'No video files found in download')
		);

		expect((await getRow(row.id)).status).toBe('failed');
		expect(requestImport).not.toHaveBeenCalled();
	});

	it('keeps a finished import of a paused torrent that has left the client', async () => {
		const row = await insertRow({ status: 'paused', addedAt: LONG_AGO() });

		await poll(row, [], () =>
			getDownloadMonitor().markImported(row.id, '/library/Example', 'torrent')
		);

		expect((await getRow(row.id)).status).toBe('seeding-imported');
	});

	it('does not recover an imported torrent from the files it left behind', async () => {
		const outputPath = join(baseDir, 'complete', 'Example.Release');
		await mkdir(outputPath, { recursive: true });
		await writeFile(join(outputPath, 'video.mkv'), 'x');
		const row = await insertRow({ status: 'paused', addedAt: LONG_AGO(), outputPath });

		await poll(row, [], () =>
			getDownloadMonitor().markImported(row.id, '/library/Example', 'torrent')
		);

		expect((await getRow(row.id)).status).toBe('seeding-imported');
		expect(requestImport).not.toHaveBeenCalled();
	});

	it('keeps a download the user marked as failed as it left the client', async () => {
		const row = await insertRow({ status: 'downloading', addedAt: LONG_AGO(), completedAt: null });

		await poll(row, [], () => failForGood(row.id));

		expect((await getRow(row.id)).status).toBe('failed');
	});

	it('counts no recovery round for a row resumed during the poll', async () => {
		// One more round would leave the returned job no import attempt
		const row = await insertRow({ status: 'awaiting', importAttempts: 9 });

		await poll(row, [], () => getDownloadMonitor().resumeDownload(row.id));

		expect(await getRow(row.id)).toMatchObject({ status: 'downloading', importAttempts: 9 });
	});

	it('keeps an import that ends as the recovery of its row runs out', async () => {
		const row = await insertRow({ status: 'awaiting', importAttempts: 12 });

		await poll(row, [], () =>
			getDownloadMonitor().markImported(row.id, '/library/Example', 'usenet')
		);

		expect((await getRow(row.id)).status).toBe('imported');
		expect(await testDb.db.select().from(downloadHistory)).toHaveLength(0);
	});

	it('leaves a release fault that is being recovered from as it is', async () => {
		const row = await insertRow({ protocol: 'usenet', status: 'importing', importFailed: true });
		const fault = `${RELEASE_FAULT_PREFIX} the import was interrupted`;
		const instance = {
			getDownloads: async () => [],
			// Asked for after the poll has looked for a release fault on the row
			getDownload: async () => {
				await testDb.db
					.update(downloadQueue)
					.set({ errorMessage: fault })
					.where(eq(downloadQueue.id, row.id));
				return reported(row);
			}
		} as unknown as IDownloadClient;

		await pollWith(instance, row);

		expect(await getRow(row.id)).toMatchObject({ status: 'importing', errorMessage: fault });
	});

	it('control: gives up on a download whose recovery has run out', async () => {
		const row = await insertRow({ status: 'awaiting', importAttempts: 12 });

		await poll(row, []);

		expect((await getRow(row.id)).status).toBe('failed');
	});

	it('control: waits for a paused torrent that has left the client', async () => {
		const row = await insertRow({ status: 'paused', addedAt: LONG_AGO() });

		await poll(row, []);

		expect((await getRow(row.id)).status).toBe('awaiting');
	});

	it('control: recovers a paused torrent from the files it left behind', async () => {
		const outputPath = join(baseDir, 'complete', 'Example.Release');
		await mkdir(outputPath, { recursive: true });
		await writeFile(join(outputPath, 'video.mkv'), 'x');
		const row = await insertRow({ status: 'paused', addedAt: LONG_AGO(), outputPath });

		await poll(row, []);

		expect((await getRow(row.id)).status).toBe('completed');
		expect(requestImport).toHaveBeenCalledWith(row.id);
	});
});

describe('a poll with no import in between (controls)', () => {
	it('control: updates a downloading row and asks for the import when it is done', async () => {
		const row = await insertRow({ status: 'downloading', progress: '0.5', completedAt: null });

		await poll(row, [reported(row)]);

		expect(await getRow(row.id)).toMatchObject({ status: 'completed', progress: '1' });
		expect(requestImport).toHaveBeenCalledWith(row.id);
	});

	it('control: writes only the row it polls', async () => {
		const row = await insertRow({ status: 'downloading', progress: '0.5', completedAt: null });
		const other = await insertRow({ status: 'downloading', progress: '0.5', completedAt: null });

		await poll(row, [reported(row)]);

		expect(await getRow(other.id)).toEqual(other);
	});

	it('control: asks for the import of a failed usenet download that left its files', async () => {
		const outputPath = join(baseDir, 'complete', 'Example.Release');
		await mkdir(outputPath, { recursive: true });
		const row = await insertRow({ protocol: 'usenet', status: 'failed', outputPath });

		await poll(row, []);

		expect((await getRow(row.id)).status).toBe('completed');
		expect(requestImport).toHaveBeenCalledWith(row.id);
	});
});
