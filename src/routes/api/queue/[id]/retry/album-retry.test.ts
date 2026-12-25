/**
 * Retrying a failed queue row. The route and the music importer run for real on
 * an in-memory database and real folders. The download client is a stand-in,
 * and of the video importer only the request is recorded.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { access, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import {
	createTestDb,
	destroyTestDb,
	clearTestDb,
	type TestDatabase
} from '../../../../../test/db-helper';
import { callHandler } from '../../../../../test/api-helper';
import {
	albums,
	artists,
	downloadClients,
	downloadHistory,
	downloadQueue,
	importFailures,
	mediaItems,
	movies,
	rootFolders,
	series
} from '#lib/server/db/schema.js';
import type { DownloadInfo } from '#lib/server/downloadClients/core/interfaces.js';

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

let reported: DownloadInfo[] = [];
const addDownload = vi.fn();
vi.mock('#lib/server/downloadClients/DownloadClientManager.js', () => ({
	getDownloadClientManager: () => ({
		getClientInstance: async () => ({ getDownloads: async () => reported, addDownload }),
		getClient: async (id: string) =>
			testDb.db.select().from(downloadClients).where(eq(downloadClients.id, id)).get()
	})
}));

const { POST } = await import('./+server');
// The route loads it on demand; loaded here, its import time is not a test's.
const { musicImportService } = await import('#lib/server/music/MusicImportService.js');

const CLIENT_ID = 'client-1';
const QUEUE_ID = 'queue-1';
const RELEASE = 'Example.Release';

let baseDir: string;
/** The client's completed folder as this host sees it. */
let complete: string;
let albumFolder: string;

beforeEach(async () => {
	clearTestDb(testDb);
	testDb.db.delete(downloadHistory).run();
	testDb.db.delete(importFailures).run();
	vi.clearAllMocks();
	requestImport.mockResolvedValue({ status: 'queued' });
	addDownload.mockResolvedValue('new-id');
	reported = [];
	baseDir = await mkdtemp(join(tmpdir(), 'cinephage-queue-retry-'));
	complete = join(baseDir, 'complete');
	albumFolder = join(baseDir, 'library', 'Example Artist', 'Example Album (2020)');
	testDb.db
		.insert(downloadClients)
		.values({
			id: CLIENT_ID,
			name: 'Example Client',
			implementation: 'qbittorrent',
			host: 'localhost',
			port: 8080,
			downloadPathLocal: complete,
			downloadPathRemote: '/remote',
			movieCategory: 'movies',
			tvCategory: 'tv',
			categoryMap: { music: 'music' }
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
	testDb.db.insert(movies).values({ id: 'movie-1', tmdbId: 1, title: 'Example', path: 'x' }).run();
	testDb.db.insert(series).values({ id: 'series-1', tmdbId: 1, title: 'Example', path: 'x' }).run();
});

afterEach(async () => {
	vi.restoreAllMocks();
	await rm(baseDir, { recursive: true, force: true });
});

afterAll(() => destroyTestDb(testDb));

const ALBUM = { mediaItemId: 'item-1' };
const MOVIE = { movieId: 'movie-1' };
const SHOW = { seriesId: 'series-1', episodeIds: ['episode-1'] };

function insertFailedRow(values: Partial<typeof downloadQueue.$inferInsert>) {
	testDb.db
		.insert(downloadQueue)
		.values({
			id: QUEUE_ID,
			downloadClientId: CLIENT_ID,
			downloadId: 'old-id',
			title: RELEASE,
			protocol: 'torrent',
			status: 'failed',
			progress: '1',
			...values
		})
		.run();
}

function readRow() {
	return testDb.db.select().from(downloadQueue).where(eq(downloadQueue.id, QUEUE_ID)).get()!;
}

/** The release's folder under one of the client's categories, with one file in it. */
async function writeRelease(category: string, fileName: string): Promise<string> {
	const folder = join(complete, category, RELEASE);
	await mkdir(folder, { recursive: true });
	// Large enough to count as audio, small enough not to be judged sparse.
	await writeFile(join(folder, fileName), Buffer.alloc(100 * 1024, 1));
	return folder;
}

/** The row's download as a client reports it when it is done. */
function finishedDownload(contentPath: string): DownloadInfo {
	return {
		id: 'old-id',
		hash: 'old-id',
		name: RELEASE,
		progress: 1,
		status: 'seeding',
		size: 100 * 1024,
		downloadSpeed: 0,
		uploadSpeed: 0,
		savePath: '/remote/music',
		contentPath,
		canMoveFiles: false,
		canBeRemoved: false
	};
}

const retry = () =>
	callHandler<Record<string, unknown>>(POST, 'POST', undefined, {
		params: { id: QUEUE_ID },
		auth: 'admin'
	});

describe('import retry', () => {
	it('imports a failed album from its stored path with the music importer', async () => {
		const outputPath = await writeRelease('music', '01 - One.flac');
		insertFailedRow({ ...ALBUM, outputPath, errorMessage: 'No linked movie or series' });

		const { status, data } = await retry();

		expect(status).toBe(200);
		expect(data).toMatchObject({ success: true, retryMode: 'import', importStatus: 'imported' });
		expect(readRow()).toMatchObject({ status: 'imported', errorMessage: null });
		expect(await readdir(albumFolder)).toEqual(['01 - One.flac']);
		expect(requestImport).not.toHaveBeenCalled();
	});

	it('imports a failed album the client still reports as finished', async () => {
		await writeRelease('music', '01 - One.flac');
		reported = [finishedDownload(`/remote/music/${RELEASE}`)];
		insertFailedRow(ALBUM);

		const { status, data } = await retry();

		expect(status).toBe(200);
		expect(data).toMatchObject({ success: true, importStatus: 'imported' });
		expect(await readdir(albumFolder)).toEqual(['01 - One.flac']);
	});

	it('rebuilds the path of an album with the music category', async () => {
		const folder = await writeRelease('music', '01 - One.flac');
		// Same name under the category an album is not in.
		await writeRelease('movies', '01 - Wrong.flac');
		insertFailedRow({
			...ALBUM,
			outputPath: join(baseDir, 'incomplete', RELEASE),
			errorMessage: 'No linked movie or series'
		});

		const { status, data } = await retry();

		expect(status).toBe(200);
		expect(data).toMatchObject({ success: true, importStatus: 'imported' });
		expect(readRow()).toMatchObject({ status: 'imported', outputPath: folder });
		expect(await readdir(albumFolder)).toEqual(['01 - One.flac']);
	});

	it.each([
		{ path: 'the stored path', stored: true },
		{ path: 'a rebuilt path', stored: false }
	])('answers 400 with the reason when the album import fails from $path', async ({ stored }) => {
		const folder = await writeRelease('music', 'readme.txt');
		insertFailedRow({
			...ALBUM,
			outputPath: stored ? folder : join(baseDir, 'incomplete', RELEASE),
			errorMessage: 'No linked movie or series'
		});

		const { status, data } = await retry();

		expect(status).toBe(400);
		expect(data).toEqual({
			success: false,
			error: expect.stringContaining('No audio files found')
		});
		expect(readRow()).toMatchObject({
			status: 'failed',
			errorMessage: expect.stringContaining('No audio files found')
		});
	});

	it('does not import an album from the folder of its whole category', async () => {
		await writeRelease('music', '01 - Other album.flac');
		reported = [finishedDownload('/remote/music')];
		insertFailedRow(ALBUM);

		const { status, data } = await retry();

		expect(status).toBe(400);
		expect(data).toEqual({
			success: false,
			error: expect.stringContaining(`Cannot import from ${join(complete, 'music')}`)
		});
		expect(readRow().status).toBe('failed');
		await expect(access(join(baseDir, 'library'))).rejects.toThrow();
	});

	it('reports an album import that is already running as such', async () => {
		const outputPath = await writeRelease('music', '01 - One.flac');
		insertFailedRow({ ...ALBUM, outputPath, errorMessage: 'No linked movie or series' });
		let letImportGo = () => {};
		const gate = new Promise<void>((resolve) => (letImportGo = resolve));
		const importFolder = musicImportService.importFolder.bind(musicImportService);
		vi.spyOn(musicImportService, 'importFolder').mockImplementation(async (...args) => {
			await gate;
			return importFolder(...args);
		});
		const running = musicImportService.importFromQueue(QUEUE_ID);

		const { status, data } = await retry();

		expect(status).toBe(200);
		expect(data).toMatchObject({
			success: true,
			message: 'Import retry initiated',
			importStatus: 'already_importing'
		});
		letImportGo();
		await running;
		expect(readRow()).toMatchObject({ status: 'imported', errorMessage: null });
		expect(await readdir(albumFolder)).toEqual(['01 - One.flac']);
	});

	it.each([
		{ kind: 'movie', target: MOVIE, category: 'movies' },
		{ kind: 'series', target: SHOW, category: 'tv' }
	])('asks the video importer for a $kind', async ({ target, category }) => {
		const folder = await writeRelease(category, 'Example.mkv');
		insertFailedRow({
			...target,
			outputPath: join(baseDir, 'incomplete', RELEASE),
			errorMessage: 'No video files found in download'
		});

		const { status, data } = await retry();

		expect(status).toBe(200);
		expect(data).toMatchObject({ success: true, importStatus: 'queued' });
		expect(requestImport.mock.calls).toEqual([[QUEUE_ID]]);
		expect(readRow()).toMatchObject({ status: 'completed', outputPath: folder });
	});
});
