/**
 * Retrying the failed import of an album from the reports page while another
 * download of the album is in the queue. The route and the music importer run
 * for real on an in-memory database and real folders.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { access, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	createTestDb,
	destroyTestDb,
	clearTestDb,
	type TestDatabase
} from '../../../../../../test/db-helper';
import { callHandler } from '../../../../../../test/api-helper';
import {
	albums,
	artists,
	downloadClients,
	downloadQueue,
	importFailures,
	mediaItems,
	movies,
	rootFolders,
	trackFiles,
	tracks
} from '#lib/server/db/schema.js';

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

const requestImport = vi.fn();
vi.mock('#lib/server/downloadClients/import/index.js', () => ({
	getImportService: () => ({ requestImport })
}));

vi.mock('#lib/server/downloadClients/DownloadClientManager.js', () => ({
	getDownloadClientManager: () => ({
		getClientInstance: async () => undefined,
		getClient: async () => undefined
	})
}));

const { POST } = await import('./+server');

let baseDir: string;
let download: string;
let albumFolder: string;

beforeEach(async () => {
	clearTestDb(testDb);
	testDb.db.delete(importFailures).run();
	vi.clearAllMocks();
	requestImport.mockResolvedValue({ status: 'queued' });
	baseDir = await mkdtemp(join(tmpdir(), 'cinephage-report-retry-'));
	download = join(baseDir, 'complete', 'Example.Release');
	albumFolder = join(baseDir, 'library', 'Example Artist', 'Example Album (2020)');
	await mkdir(download, { recursive: true });
	// Large enough to count as audio, small enough not to be judged sparse.
	await writeFile(join(download, '01 - One.flac'), Buffer.alloc(100 * 1024, 1));
	testDb.db
		.insert(downloadClients)
		.values({
			id: 'client-1',
			name: 'Example Client',
			implementation: 'qbittorrent',
			host: 'localhost',
			port: 8080
		})
		.run();
	testDb.db
		.insert(rootFolders)
		.values({ id: 'root-1', name: 'Music', path: join(baseDir, 'library'), mediaType: 'music' })
		.run();
	testDb.db
		.insert(mediaItems)
		.values({ id: 'item-1', kind: 'album', title: 'Example Album', year: 2020 })
		.run();
	testDb.db.insert(artists).values({ id: 'artist-1', name: 'Example Artist' }).run();
	testDb.db
		.insert(albums)
		.values({
			id: 'album-1',
			mediaItemId: 'item-1',
			artistId: 'artist-1',
			title: 'Example Album',
			year: 2020,
			rootFolderId: 'root-1',
			hasFile: false
		})
		.run();
	testDb.db
		.insert(tracks)
		.values({ id: 'track-1', albumId: 'album-1', title: 'One', trackNumber: 1, position: 1 })
		.run();
	testDb.db.insert(movies).values({ id: 'movie-1', tmdbId: 1, title: 'Example', path: 'x' }).run();
});

afterEach(async () => {
	await rm(baseDir, { recursive: true, force: true });
});

afterAll(() => destroyTestDb(testDb));

function insertFailure(target: Partial<typeof downloadQueue.$inferInsert>) {
	testDb.db
		.insert(downloadQueue)
		.values({
			id: 'queue-1',
			downloadClientId: 'client-1',
			downloadId: 'old-id',
			title: 'Example.Release',
			protocol: 'torrent',
			status: 'failed',
			outputPath: download,
			errorMessage: 'No linked movie or series',
			...target
		})
		.run();
	testDb.db
		.insert(importFailures)
		.values({
			id: 'failure-1',
			releaseTitle: 'Example.Release',
			sourcePath: download,
			downloadClientId: 'client-1',
			failureStage: 'transfer',
			reason: 'transfer_failed',
			failedAt: new Date().toISOString(),
			status: 'failed'
		})
		.run();
}

function insertOtherRow(target: Partial<typeof downloadQueue.$inferInsert>) {
	testDb.db
		.insert(downloadQueue)
		.values({
			id: 'queue-2',
			downloadClientId: 'client-1',
			downloadId: 'other-id',
			title: 'Other.Release',
			protocol: 'torrent',
			status: 'downloading',
			...target
		})
		.run();
}

const readRow = () =>
	testDb.db
		.select()
		.from(downloadQueue)
		.all()
		.find((row) => row.id === 'queue-1')!;
const readFailure = () => testDb.db.select().from(importFailures).all()[0];

const retry = () =>
	callHandler<Record<string, unknown>>(POST, 'POST', undefined, {
		params: { id: 'failure-1' },
		auth: 'admin'
	});

describe('import retry from the reports page', () => {
	it('does not import an album while another download of it is in the queue', async () => {
		insertFailure({ mediaItemId: 'item-1' });
		insertOtherRow({ mediaItemId: 'item-1' });
		const row = readRow();
		const failure = readFailure();

		const { status, data } = await retry();

		expect(status).toBe(409);
		expect(data).toEqual({
			success: false,
			error: 'Another download of this album is still in the queue. Wait for it or remove it first.'
		});
		expect(readRow()).toEqual(row);
		expect(readFailure()).toEqual(failure);
		expect(testDb.db.select().from(trackFiles).all()).toEqual([]);
		await expect(access(albumFolder)).rejects.toThrow();
	});

	it('control: imports an album with no other download', async () => {
		insertFailure({ mediaItemId: 'item-1' });

		const { status, data } = await retry();

		expect(status).toBe(200);
		expect(data).toMatchObject({ success: true, importStatus: 'imported' });
		expect(readRow().status).toBe('imported');
		expect(testDb.db.select().from(trackFiles).all()).toHaveLength(1);
		expect(await readdir(albumFolder)).toEqual(['01 - One.flac']);
	});

	it('control: imports a film while another download of it is in the queue', async () => {
		insertFailure({ movieId: 'movie-1' });
		insertOtherRow({ movieId: 'movie-1' });

		const { status, data } = await retry();

		expect(status).toBe(200);
		expect(data).toMatchObject({ success: true, importStatus: 'queued' });
		expect(requestImport).toHaveBeenCalledExactlyOnceWith('queue-1');
		expect(readRow().status).toBe('completed');
	});
});
