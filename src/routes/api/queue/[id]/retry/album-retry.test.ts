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
import { asMappedPath } from '../../../../../test/path-helper';
import { callHandler } from '../../../../../test/api-helper';
import {
	acquisitionIntents,
	acquisitionReservations,
	albums,
	artists,
	downloadClients,
	downloadHistory,
	downloadQueue,
	importFailures,
	indexers,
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
let nativeRetry: { retryDownload?: () => Promise<string> } = {};
let hasNoCategories = false;
vi.mock('#lib/server/downloadClients/DownloadClientManager.js', () => ({
	getDownloadClientManager: () => ({
		getClientInstance: async () => ({
			getDownloads: async () => reported,
			addDownload,
			hasNoCategories,
			...nativeRetry
		}),
		getClient: async (id: string) =>
			testDb.db.select().from(downloadClients).where(eq(downloadClients.id, id)).get()
	})
}));

vi.mock('#lib/server/downloads/trustedDownloadOrigin.js', () => ({
	findTrustedDownloadOrigin: async (url: string | null, indexerId: string | null) =>
		url === 'http://hydra:5076/get/1' && indexerId === 'hydra' ? 'http://hydra:5076' : undefined
}));

const { POST } = await import('./+server');
// The route loads it on demand; loaded here, its import time is not a test's.
const { musicImportService } = await import('#lib/server/music/MusicImportService.js');
const { acquisitionService } = await import('#lib/server/acquisition/AcquisitionService.js');

const CLIENT_ID = 'client-1';
const QUEUE_ID = 'queue-1';
const RELEASE = 'Example.Release';

let baseDir: string;
/** The client's completed folder as this host sees it. */
let complete: string;
let albumFolder: string;

beforeEach(async () => {
	clearTestDb(testDb);
	testDb.db.delete(acquisitionReservations).run();
	testDb.db.delete(acquisitionIntents).run();
	testDb.db.delete(downloadHistory).run();
	testDb.db.delete(importFailures).run();
	vi.clearAllMocks();
	requestImport.mockResolvedValue({ status: 'queued' });
	addDownload.mockResolvedValue('new-id');
	reported = [];
	nativeRetry = {};
	hasNoCategories = false;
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

	it.each([
		{ source: 'the stored path', inClient: false },
		{ source: 'the path the client reports', inClient: true }
	])('imports an album that is one file from $source', async ({ inClient }) => {
		const file = join(await writeRelease('music', '01 - One.flac'), '01 - One.flac');
		if (inClient) reported = [finishedDownload(`/remote/music/${RELEASE}/01 - One.flac`)];
		insertFailedRow({
			...ALBUM,
			outputPath: inClient ? null : file,
			errorMessage: 'No linked movie or series'
		});

		const { status, data } = await retry();

		expect(status).toBe(200);
		expect(data).toMatchObject({ success: true, importStatus: 'imported' });
		expect(readRow()).toMatchObject({
			status: 'imported',
			outputPath: inClient ? asMappedPath(file) : file
		});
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
			error: expect.stringContaining(`Cannot import from ${asMappedPath(join(complete, 'music'))}`)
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

describe('download retry', () => {
	it('tells the client that the link belongs to a configured indexer', async () => {
		testDb.db
			.insert(indexers)
			.values({ id: 'hydra', name: 'Hydra', definitionId: 'newznab', baseUrl: 'http://hydra:5076' })
			.onConflictDoNothing()
			.run();
		insertFailedRow({
			...ALBUM,
			protocol: 'usenet',
			progress: '0',
			indexerId: 'hydra',
			downloadUrl: 'http://hydra:5076/get/1'
		});

		expect((await retry()).status).toBe(200);

		expect(addDownload).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ trustedDownloadOrigin: 'http://hydra:5076' })
		);
	});

	/** A failure no import retry can fix, so the release has to be downloaded again. */
	const errorMessage = 'ENOSPC: no space left on device';
	const magnetUrl = 'magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567';
	const downloadUrl = 'http://indexer.example/release.nzb';

	it('adds a torrent album again under the music category, in the folder of the grab', async () => {
		insertFailedRow({ ...ALBUM, magnetUrl, errorMessage });
		const rearm = vi.spyOn(acquisitionService, 'rearmForQueueId');

		const { status, data } = await retry();

		expect(status).toBe(200);
		expect(data).toMatchObject({ success: true, message: 'Download retry initiated' });
		expect(addDownload).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				magnetUri: magnetUrl,
				category: 'music',
				savePath: '/remote/music',
				title: RELEASE
			})
		);
		expect(readRow()).toMatchObject({ status: 'queued', downloadId: 'new-id', errorMessage: null });
		expect(rearm).not.toHaveBeenCalled();
	});

	it('adds a usenet album again under the music category', async () => {
		insertFailedRow({ ...ALBUM, protocol: 'usenet', downloadUrl, errorMessage });

		const { status } = await retry();

		expect(status).toBe(200);
		expect(addDownload).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ downloadUrl, category: 'music' })
		);
		expect(addDownload.mock.calls[0][0].savePath).toBeUndefined();
		expect(readRow()).toMatchObject({ status: 'queued', downloadId: 'new-id' });
	});

	it("prefers the client's own retry for an album", async () => {
		nativeRetry = { retryDownload: async () => 'retried-id' };
		insertFailedRow({ ...ALBUM, protocol: 'usenet', downloadUrl, errorMessage });

		const { status } = await retry();

		expect(status).toBe(200);
		expect(addDownload).not.toHaveBeenCalled();
		expect(readRow()).toMatchObject({ status: 'queued', downloadId: 'retried-id' });
	});

	it("needs no music category for the client's own retry", async () => {
		testDb.db.update(downloadClients).set({ categoryMap: null }).run();
		nativeRetry = { retryDownload: async () => 'retried-id' };
		insertFailedRow({ ...ALBUM, protocol: 'usenet', downloadUrl, errorMessage });

		const { status, data } = await retry();

		expect(status).toBe(200);
		expect(data).toMatchObject({ success: true, message: 'Download retry initiated' });
		expect(addDownload).not.toHaveBeenCalled();
		expect(readRow()).toMatchObject({ status: 'queued', downloadId: 'retried-id' });
	});

	it('refuses to add an album to a client without a music category', async () => {
		testDb.db.update(downloadClients).set({ categoryMap: null }).run();
		insertFailedRow({ ...ALBUM, magnetUrl, errorMessage });

		const { status, data } = await retry();

		expect(status).toBe(400);
		expect(data).toEqual({
			success: false,
			error: 'Download client "Example Client" has no music category configured'
		});
		expect(addDownload).not.toHaveBeenCalled();
		expect(readRow()).toMatchObject({ status: 'failed', errorMessage });
	});

	it.each([
		{
			stored: 'no category',
			categoryMap: null,
			remote: '/remote',
			category: '',
			savePath: '/remote'
		},
		{ stored: 'no category and no remote path', categoryMap: null, remote: null, category: '' },
		{
			stored: 'no category and the root "/"',
			categoryMap: null,
			remote: '/',
			category: '',
			savePath: '/'
		},
		{
			stored: 'no category and a drive root',
			categoryMap: null,
			remote: 'D:/',
			category: '',
			savePath: 'D:/'
		},
		{
			stored: 'a music category',
			categoryMap: { music: 'music' },
			remote: '/remote/',
			category: 'music',
			savePath: '/remote/music'
		}
	])(
		'adds an album again through a client without categories that has $stored',
		async ({ categoryMap, remote, category, savePath }) => {
			testDb.db.update(downloadClients).set({ categoryMap, downloadPathRemote: remote }).run();
			hasNoCategories = true;
			insertFailedRow({ ...ALBUM, magnetUrl, errorMessage });

			const { status } = await retry();

			expect(status).toBe(200);
			expect(addDownload).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({ magnetUri: magnetUrl, category })
			);
			expect(addDownload.mock.calls[0][0].savePath).toBe(savePath);
			expect(readRow()).toMatchObject({ status: 'queued', downloadId: 'new-id' });
		}
	);

	it.each([
		{ kind: 'movie', target: MOVIE, category: 'movies' },
		{ kind: 'series', target: SHOW, category: 'tv' }
	])('re-arms the acquisition of a $kind and keeps its category', async ({ target, category }) => {
		insertFailedRow({ ...target, magnetUrl, errorMessage });
		const rearm = vi.spyOn(acquisitionService, 'rearmForQueueId');

		const { status } = await retry();

		expect(status).toBe(200);
		expect(rearm).toHaveBeenCalledExactlyOnceWith(QUEUE_ID);
		await expect(rearm.mock.results[0].value).resolves.toMatchObject({ ok: true });
		expect(addDownload).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ category }));
		expect(addDownload.mock.calls[0][0].savePath).toBeUndefined();
		expect(readRow()).toMatchObject({ status: 'queued', downloadId: 'new-id' });
	});

	it('still refuses a row without any media target', async () => {
		insertFailedRow({ magnetUrl, errorMessage });

		const { status, data } = await retry();

		expect(status).toBe(409);
		expect(data).toEqual({ success: false, error: 'Queue item has no media target' });
		expect(addDownload).not.toHaveBeenCalled();
	});
});

describe('Soulseek retry', () => {
	// What MusicGrabService stores: no magnet and no download URL.
	const soulseekRow = {
		...ALBUM,
		protocol: 'soulseek' as const,
		progress: '0.3',
		errorMessage: 'Transfer failed'
	};

	it('asks the client to retry a row that has no download URL', async () => {
		const retryDownload = vi.fn().mockResolvedValue('new-batch');
		nativeRetry = { retryDownload };
		insertFailedRow(soulseekRow);

		const { status } = await retry();

		expect(status).toBe(200);
		expect(retryDownload).toHaveBeenCalledWith('old-id');
		expect(addDownload).not.toHaveBeenCalled();
		expect(readRow()).toMatchObject({ status: 'queued', downloadId: 'new-batch' });
	});

	it.each([
		['no longer has the download', vi.fn().mockResolvedValue(undefined)],
		['fails to retry it', vi.fn().mockRejectedValue(new Error('peer offline'))]
	])('refuses and keeps the row failed when the client %s', async (_case, retryDownload) => {
		nativeRetry = { retryDownload };
		insertFailedRow(soulseekRow);

		const { status, data } = await retry();

		expect(status).toBe(400);
		expect(data.error).toMatch(/could not retry/);
		expect(addDownload).not.toHaveBeenCalled();
		expect(readRow()).toMatchObject({ status: 'failed', downloadId: 'old-id' });
	});
});
