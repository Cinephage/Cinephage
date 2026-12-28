/**
 * A usenet download is deleted after a move import, because nothing seeds
 * from it. The movie import takes the largest candidate video file and never
 * looks at the others, so another cut or the second half of a two-part
 * release used to be lost together with the folder, without a word about it.
 * A candidate of at least half the imported size keeps the folder.
 */

import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { randomUUID } from 'node:crypto';
import { access, mkdir, mkdtemp, rm, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { eq } from 'drizzle-orm';
import { createTestDb, clearTestDb, type TestDatabase } from '../../../../test/db-helper';
import {
	downloadClients,
	downloadHistory,
	downloadQueue,
	movieFiles,
	movies,
	rootFolders,
	settings
} from '#lib/server/db/schema.js';
import { fileManagementSchema } from '#lib/validation/schemas.js';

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

const markImported = vi.fn();
const markFailed = vi.fn();
vi.mock('../monitoring/DownloadMonitorService', () => ({
	downloadMonitor: {
		markImporting: vi.fn(async () => 'success'),
		markImported: (...args: unknown[]) => markImported(...args),
		markFailed: (...args: unknown[]) => markFailed(...args)
	}
}));

// What SABnzbd and NZBGet report for a finished download.
vi.mock('../DownloadClientManager', () => ({
	getDownloadClientManager: () => ({
		getEnabledClients: async () => [],
		getClientInstance: async () => ({
			getDownload: async () => ({ status: 'completed', canMoveFiles: true })
		})
	})
}));

// Every child logger shares these, so a test can see what the service reported.
const logWarn = vi.hoisted(() => vi.fn());
vi.mock('#lib/logging/index.js', async (importOriginal) => {
	const actual = await importOriginal<typeof import('#lib/logging/index.js')>();
	const logger = { info: vi.fn(), warn: logWarn, error: vi.fn(), debug: vi.fn() };
	return { ...actual, createChildLogger: () => logger };
});

const MEDIA_INFO = { videoCodec: 'hevc', width: 1920, height: 1080 };
const extractMediaInfo = vi.fn();
vi.mock('#lib/server/library/media-info.js', async (importOriginal) => {
	const actual = await importOriginal<typeof import('#lib/server/library/media-info.js')>();
	return {
		...actual,
		mediaInfoService: { extractMediaInfo: (...args: unknown[]) => extractMediaInfo(...args) }
	};
});

const { ImportService } = await import('./ImportService');
const { ImportMode } = await import('./FileTransfer');
const { ImportWorker } = await import('#lib/server/workers/ImportWorker.js');
const { invalidateFileManagementCache, setFileManagementSettings } =
	await import('#lib/server/settings/file-management.js');

const USENET_CLIENT_ID = 'dc-movie-usenet';
const TORRENT_CLIENT_ID = 'dc-movie-torrent';
const MOVIE_ROOT_FOLDER_ID = 'rf-movie-multi';
const RELEASE_TITLE = 'Example.Movie.2020.1080p.WEB-DL-GROUP';
const MB = 1024 * 1024;

type QueueRow = typeof downloadQueue.$inferSelect;

type ImportJobResult = {
	success: boolean;
	error?: string;
	importedFiles: Array<{ sourcePath: string; transferMode?: string }>;
	failedFiles: Array<{ sourcePath: string; error?: string }>;
};

type ImportMovie = (
	queueItem: QueueRow,
	worker: InstanceType<typeof ImportWorker>,
	importOptions: Record<string, unknown>,
	canMoveFiles: boolean
) => Promise<ImportJobResult>;

async function exists(path: string): Promise<boolean> {
	return access(path).then(
		() => true,
		() => false
	);
}

describe('ImportService usenet source cleanup after a movie import', () => {
	let workDir: string;
	let movieRootDir: string;
	let downloadDir: string;
	let service: ReturnType<typeof ImportService.getInstance>;
	let cleanupUsenetSource: MockInstance<(sourcePath: string) => Promise<void>>;

	beforeEach(async () => {
		clearTestDb(testDb);
		testDb.db.delete(downloadHistory).run();
		testDb.db.delete(settings).run();
		invalidateFileManagementCache();
		markImported.mockReset();
		markFailed.mockReset();
		logWarn.mockReset();
		extractMediaInfo.mockReset().mockResolvedValue(MEDIA_INFO);

		workDir = await mkdtemp(join(tmpdir(), 'cinephage-movie-multi-'));
		movieRootDir = join(workDir, 'library', 'movies');
		await mkdir(movieRootDir, { recursive: true });
		await testDb.db.insert(rootFolders).values({
			id: MOVIE_ROOT_FOLDER_ID,
			name: 'Movies',
			path: movieRootDir,
			mediaType: 'movie'
		});

		// The folder the download client completed the download into. As deep
		// as a real one: the cleanup refuses anything that looks like a base
		// directory.
		downloadDir = join(workDir, 'downloads', 'complete', 'movies', RELEASE_TITLE);
		await mkdir(downloadDir, { recursive: true });

		await testDb.db.insert(downloadClients).values([
			{
				id: USENET_CLIENT_ID,
				name: 'sab',
				implementation: 'sabnzbd',
				enabled: true,
				host: 'localhost',
				port: 8080,
				useSsl: false
			},
			{
				id: TORRENT_CLIENT_ID,
				name: 'qbit',
				implementation: 'qbittorrent',
				enabled: true,
				host: 'localhost',
				port: 8081,
				useSsl: false
			}
		]);

		ImportService.resetInstance();
		service = ImportService.getInstance();
		cleanupUsenetSource = vi.spyOn(
			service as unknown as { cleanupUsenetSource: (sourcePath: string) => Promise<void> },
			'cleanupUsenetSource'
		);
	});

	afterEach(async () => {
		// The import does not await the cleanup; let it finish before the
		// directory goes away under it.
		await Promise.all(cleanupUsenetSource.mock.results.map((call) => call.value));
		cleanupUsenetSource.mockRestore();
		await rm(workDir, { recursive: true, force: true });
	});

	async function addVideo(relativePath: string, sizeMb: number): Promise<string> {
		const path = join(downloadDir, relativePath);
		await mkdir(dirname(path), { recursive: true });
		await writeFile(path, Buffer.alloc(1, 1));
		await truncate(path, sizeMb * MB);
		return path;
	}

	/** The release as a finished usenet download, unless the values say otherwise. */
	async function seedMovieQueueItem(values: Partial<typeof downloadQueue.$inferInsert> = {}) {
		const movieId = randomUUID();
		await testDb.db.insert(movies).values({
			id: movieId,
			tmdbId: 7002,
			title: 'Example Movie',
			year: 2020,
			path: 'Example Movie (2020)',
			rootFolderId: MOVIE_ROOT_FOLDER_ID,
			hasFile: false
		});
		const id = randomUUID();
		await testDb.db.insert(downloadQueue).values({
			id,
			downloadClientId: USENET_CLIENT_ID,
			downloadId: `SABnzbd_nzo_${id.slice(0, 8)}`,
			protocol: 'usenet',
			status: 'completed',
			outputPath: downloadDir,
			title: RELEASE_TITLE,
			movieId,
			...values
		} as typeof downloadQueue.$inferInsert);
		const [row] = await testDb.db.select().from(downloadQueue).where(eq(downloadQueue.id, id));
		return row;
	}

	async function historyFor(queueItem: QueueRow) {
		return testDb.db
			.select()
			.from(downloadHistory)
			.where(eq(downloadHistory.downloadId, queueItem.downloadId));
	}

	function runImportMovie(
		queueItem: QueueRow,
		canMoveFiles: boolean,
		importOptions: Record<string, unknown> = {}
	) {
		const worker = new ImportWorker({
			queueItemId: queueItem.id,
			mediaType: 'movie',
			title: 'Example Movie'
		});
		const run = (service as unknown as { importMovie: ImportMovie }).importMovie(
			queueItem,
			worker,
			importOptions,
			canMoveFiles
		);
		return { worker, run };
	}

	it('removes the source after the only video of the download is imported', async () => {
		await addVideo(`${RELEASE_TITLE}.mkv`, 70);
		// Not candidates: a sample, bonus material and a non-video file.
		await addVideo('Sample/example.movie.2020.sample.mkv', 20);
		await addVideo('Extras/Example.Movie.2020.Interview.mkv', 60);
		await writeFile(join(downloadDir, 'example.movie.2020.nfo'), 'nfo');
		const queueItem = await seedMovieQueueItem();

		const result = await runImportMovie(queueItem, true).run;

		expect(result.success).toBe(true);
		expect(cleanupUsenetSource).toHaveBeenCalledExactlyOnceWith(downloadDir);
		await cleanupUsenetSource.mock.results[0]!.value;
		expect(await exists(downloadDir)).toBe(false);

		const [history] = await historyFor(queueItem);
		expect(history.status).toBe('imported');
		expect(history.statusReason).toBeNull();
	});

	it('keeps the source when a DVD next to the imported video was left out', async () => {
		await addVideo(`${RELEASE_TITLE}.mkv`, 700);
		const dvdFile = await addVideo('VIDEO_TS/VTS_01_1.VOB', 1024);
		await addVideo('VIDEO_TS/VTS_01_2.VOB', 1024);
		const queueItem = await seedMovieQueueItem();

		const run = runImportMovie(queueItem, true, { releaseTitle: RELEASE_TITLE }).run;
		expect((await run).success).toBe(true);

		expect(cleanupUsenetSource).not.toHaveBeenCalled();
		expect(await exists(dvdFile)).toBe(true);
		expect((await historyFor(queueItem))[0].statusReason).toBe(
			`Imported ${RELEASE_TITLE}.mkv; a DVD or disc image next to it was not imported - download folder kept: ${downloadDir}`
		);
	});

	it('keeps the source when the download holds a video the import did not take', async () => {
		// The movie import takes the largest file and never looks at the other.
		const taken = await addVideo(`${RELEASE_TITLE}.mkv`, 70);
		const leftBehind = await addVideo('Example.Movie.2020.Alternate.Cut.1080p.mkv', 60);
		const queueItem = await seedMovieQueueItem();

		const { worker, run } = runImportMovie(queueItem, true);
		const result = await run;

		expect(result.success).toBe(true);
		expect(result.importedFiles).toHaveLength(1);
		expect(result.importedFiles[0].sourcePath).toBe(taken);
		expect(await exists(taken)).toBe(false);

		expect(cleanupUsenetSource).not.toHaveBeenCalled();
		expect(await exists(leftBehind)).toBe(true);

		// The item closes as imported, as before, and says what was left where.
		expect(markImported).toHaveBeenCalledWith(
			queueItem.id,
			expect.stringContaining(join(movieRootDir, 'Example Movie (2020)')),
			'usenet'
		);
		expect(markFailed).not.toHaveBeenCalled();
		const history = await historyFor(queueItem);
		expect(history).toHaveLength(1);
		expect(history[0].status).toBe('imported');
		expect(history[0].statusReason).toBe(
			`Imported the largest of 2 video files; 1 more of at least half its size not imported - download folder kept: ${downloadDir}`
		);
		expect(
			worker.logs.some(
				(entry) => entry.level === 'warn' && entry.message === history[0].statusReason
			)
		).toBe(true);
	});

	it.each([
		{
			name: 'the second part of a two-part release',
			taken: 'Example.Movie.2020.CD1.mkv',
			other: 'Example.Movie.2020.CD2.mkv',
			takenMb: 200,
			otherMb: 190
		},
		{
			name: 'a video of exactly half the imported size',
			taken: `${RELEASE_TITLE}.mkv`,
			other: 'Example.Movie.2020.Other.mkv',
			takenMb: 200,
			otherMb: 100
		}
	])('keeps the source for $name', async ({ taken, other, takenMb, otherMb }) => {
		await addVideo(taken, takenMb);
		const leftBehind = await addVideo(other, otherMb);
		const queueItem = await seedMovieQueueItem();

		const result = await runImportMovie(queueItem, true).run;

		expect(result.success).toBe(true);
		expect(cleanupUsenetSource).not.toHaveBeenCalled();
		expect(await exists(leftBehind)).toBe(true);
	});

	it.each([
		{
			// Obfuscated posts: nothing in the name says it is a sample.
			name: 'an unmarked sample above the size floor',
			other: 'a8f3k2.mkv',
			takenMb: 700,
			otherMb: 60
		},
		{
			name: 'a video just below half the imported size',
			other: 'Example.Movie.2020.Making.Of.mkv',
			takenMb: 200,
			otherMb: 99
		}
	])('removes the source despite $name', async ({ other, takenMb, otherMb }) => {
		await addVideo(`${RELEASE_TITLE}.mkv`, takenMb);
		await addVideo(other, otherMb);
		const queueItem = await seedMovieQueueItem();

		const result = await runImportMovie(queueItem, true).run;

		expect(result.success).toBe(true);
		expect(cleanupUsenetSource).toHaveBeenCalledExactlyOnceWith(downloadDir);
		const [history] = await historyFor(queueItem);
		expect(history.statusReason).toBeNull();
	});

	it('notes the kept folder on a history entry that converts an earlier failure', async () => {
		await addVideo(`${RELEASE_TITLE}.mkv`, 70);
		await addVideo('Example.Movie.2020.Alternate.Cut.1080p.mkv', 60);
		const queueItem = await seedMovieQueueItem();
		await testDb.db.insert(downloadHistory).values({
			downloadClientId: USENET_CLIENT_ID,
			downloadId: queueItem.downloadId,
			title: queueItem.title,
			movieId: queueItem.movieId,
			protocol: 'usenet',
			status: 'failed',
			statusReason: 'No video files found in download',
			grabbedAt: queueItem.addedAt
		});

		await runImportMovie(queueItem, true).run;

		const history = await historyFor(queueItem);
		expect(history).toHaveLength(1);
		expect(history[0].status).toBe('imported');
		expect(history[0].statusReason).toContain(`download folder kept: ${downloadDir}`);
	});

	it('keeps the source for a second part in a subfolder', async () => {
		await addVideo('Example.Movie.2020.CD1.mkv', 200);
		const leftBehind = await addVideo('CD2/Example.Movie.2020.CD2.mkv', 190);
		const queueItem = await seedMovieQueueItem();

		await runImportMovie(queueItem, true).run;

		expect(cleanupUsenetSource).not.toHaveBeenCalled();
		expect(await exists(leftBehind)).toBe(true);
	});

	it('counts only the videos of comparable size among three', async () => {
		await addVideo('Example.Movie.2020.CD1.mkv', 200);
		await addVideo('Example.Movie.2020.CD2.mkv', 190);
		await addVideo('Example.Movie.2020.Making.Of.mkv', 60);
		const queueItem = await seedMovieQueueItem();

		await runImportMovie(queueItem, true).run;

		const [history] = await historyFor(queueItem);
		expect(history.statusReason).toBe(
			`Imported the largest of 3 video files; 1 more of at least half its size not imported - download folder kept: ${downloadDir}`
		);
	});

	it('still imports when the id for the webhook cannot be assigned', async () => {
		const ids = await import('#lib/server/arr/ArrIdMappingService.js');
		const notifications = await import('#lib/server/arr/notifications.js');
		await notifications.createNotification('radarr', {
			name: 'hook',
			onDownload: true,
			fields: [{ name: 'url', value: 'http://hooks.test/' }]
		});
		const assign = vi
			.spyOn(ids, 'getOrAssignArrId')
			.mockRejectedValue(new Error('database is locked'));
		try {
			await addVideo(`${RELEASE_TITLE}.mkv`, 70);
			const result = await runImportMovie(await seedMovieQueueItem(), true).run;
			expect(result.success).toBe(true);
			await vi.waitFor(() => expect(assign).toHaveBeenCalledWith('movieFile', expect.any(String)));
		} finally {
			assign.mockRestore();
		}
	});

	it('still imports when the note cannot be written to the history', async () => {
		await addVideo(`${RELEASE_TITLE}.mkv`, 70);
		await addVideo('Example.Movie.2020.Alternate.Cut.1080p.mkv', 60);
		const queueItem = await seedMovieQueueItem();
		const update = testDb.db.update.bind(testDb.db);
		const failingUpdate = vi.spyOn(testDb.db, 'update').mockImplementation((table) => {
			if (Object.is(table, downloadHistory)) throw new Error('database is locked');
			return update(table);
		});

		const result = await runImportMovie(queueItem, true).run;
		failingUpdate.mockRestore();

		expect(result.success).toBe(true);
		expect(markFailed).not.toHaveBeenCalled();
		expect(cleanupUsenetSource).not.toHaveBeenCalled();
		expect(logWarn).toHaveBeenCalledWith(
			{ queueId: queueItem.id, err: 'database is locked' },
			'[ImportService] Failed to note the kept usenet source in the history'
		);
		const [history] = await historyFor(queueItem);
		expect(history.status).toBe('imported');
		expect(history.statusReason).toBeNull();
	});

	describe('appending to the history entry', () => {
		const MOVIE_FILE_ID = 'mf-appended';
		const append = (queueItem: QueueRow) =>
			(
				service as unknown as {
					appendHistoryReason: (
						queueItem: QueueRow,
						movieFileId: string,
						note: string
					) => Promise<void>;
				}
			).appendHistoryReason(queueItem, MOVIE_FILE_ID, 'the note');

		async function seedEntry(queueItem: QueueRow, grabbedAt: string | null) {
			await testDb.db.insert(movieFiles).values({
				id: MOVIE_FILE_ID,
				movieId: queueItem.movieId!,
				relativePath: `${RELEASE_TITLE}.mkv`
			});
			await testDb.db.insert(downloadHistory).values({
				downloadClientId: USENET_CLIENT_ID,
				downloadId: queueItem.downloadId,
				title: queueItem.title,
				protocol: 'usenet',
				status: 'imported',
				statusReason: 'an earlier reason',
				movieFileId: MOVIE_FILE_ID,
				grabbedAt
			});
		}

		it('keeps an existing reason and adds the note after it', async () => {
			const queueItem = await seedMovieQueueItem();
			await seedEntry(queueItem, queueItem.addedAt);

			await append(queueItem);

			const [history] = await historyFor(queueItem);
			expect(history.statusReason).toBe('an earlier reason; the note');
		});

		it('changes nothing when this grab has no entry', async () => {
			const queueItem = await seedMovieQueueItem();
			// The same movie file, recorded for another grab.
			await seedEntry(queueItem, '2020-01-01T00:00:00.000Z');

			await expect(append(queueItem)).resolves.toBeUndefined();

			const history = await historyFor(queueItem);
			expect(history).toHaveLength(1);
			expect(history[0].statusReason).toBe('an earlier reason');
		});
	});

	it('keeps the source when the import runs as the monitor requests it, in the default move mode', async () => {
		// Everything at its default except the free-space floor, so the
		// test does not depend on the disk it runs on.
		await setFileManagementSettings(fileManagementSchema.parse({ minimumFreeSpaceGb: 0 }));
		await addVideo(`${RELEASE_TITLE}.mkv`, 70);
		const leftBehind = await addVideo('Example.Movie.2020.Alternate.Cut.1080p.mkv', 60);
		const queueItem = await seedMovieQueueItem();

		const result = await service.processImport(queueItem.id);

		expect(result.success).toBe(true);
		expect(result.importedFiles).toHaveLength(1);
		expect(cleanupUsenetSource).not.toHaveBeenCalled();
		expect(await exists(leftBehind)).toBe(true);
		const [history] = await historyFor(queueItem);
		expect(history.statusReason).toContain(`download folder kept: ${downloadDir}`);
	});

	it('leaves the failure path alone when the file cannot be imported', async () => {
		const source = await addVideo(`${RELEASE_TITLE}.mkv`, 70);
		// ffprobe cannot read the file: the import fails before any transfer.
		extractMediaInfo.mockResolvedValue(null);
		const queueItem = await seedMovieQueueItem();

		const result = await runImportMovie(queueItem, true).run;

		expect(result.success).toBe(false);
		expect(markFailed).toHaveBeenCalledWith(
			queueItem.id,
			'Media validation failed: ffprobe could not read the file'
		);
		expect(markImported).not.toHaveBeenCalled();
		expect(cleanupUsenetSource).not.toHaveBeenCalled();
		expect(await exists(source)).toBe(true);
	});

	describe('imports that never delete the source', () => {
		const TORRENT_HASH = 'a1b2c3d4e5'.repeat(4);
		const modes = [
			{
				name: 'a usenet download in copy mode',
				queueValues: {},
				canMoveFiles: false,
				importOptions: {},
				protocol: 'usenet'
			},
			{
				// canMoveFiles=true: the client reports that the files may be moved.
				name: 'a torrent that has finished seeding',
				queueValues: {
					downloadClientId: TORRENT_CLIENT_ID,
					downloadId: TORRENT_HASH,
					infoHash: TORRENT_HASH,
					protocol: 'torrent'
				},
				canMoveFiles: true,
				importOptions: {},
				protocol: 'torrent'
			},
			{
				// The library symlink points into the download folder.
				name: 'a usenet download in symlink mode',
				queueValues: {},
				canMoveFiles: true,
				importOptions: { effectiveImportMode: ImportMode.Symlink },
				protocol: 'usenet'
			}
		];

		it.each(modes)(
			'does not delete the folder of $name after its only video is imported',
			async ({ queueValues, canMoveFiles, importOptions, protocol }) => {
				await addVideo(`${RELEASE_TITLE}.mkv`, 70);
				const queueItem = await seedMovieQueueItem(queueValues);

				const result = await runImportMovie(queueItem, canMoveFiles, importOptions).run;

				expect(result.success).toBe(true);
				expect(cleanupUsenetSource).not.toHaveBeenCalled();
				expect(await exists(downloadDir)).toBe(true);
				expect(markImported).toHaveBeenCalledWith(queueItem.id, expect.any(String), protocol);
			}
		);

		it.each(modes)(
			'says nothing about a second video in $name, where nothing is deleted',
			async ({ queueValues, canMoveFiles, importOptions }) => {
				await addVideo(`${RELEASE_TITLE}.mkv`, 70);
				const other = await addVideo('Example.Movie.2020.Alternate.Cut.1080p.mkv', 60);
				const queueItem = await seedMovieQueueItem(queueValues);

				const result = await runImportMovie(queueItem, canMoveFiles, importOptions).run;

				expect(result.success).toBe(true);
				expect(cleanupUsenetSource).not.toHaveBeenCalled();
				expect(await exists(other)).toBe(true);
				const [history] = await historyFor(queueItem);
				expect(history.statusReason).toBeNull();
			}
		);
	});
});
