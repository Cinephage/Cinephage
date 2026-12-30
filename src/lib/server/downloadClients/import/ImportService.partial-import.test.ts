/**
 * A usenet download is deleted after a move import, because nothing seeds
 * from it. That is only safe once every candidate video file has reached the
 * library: a season pack of which only some files could be imported used to
 * close as imported and lose the other files together with the folder.
 */

import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { randomUUID } from 'node:crypto';
import { access, lstat, mkdir, mkdtemp, rm, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { eq } from 'drizzle-orm';
import { createTestDb, clearTestDb, type TestDatabase } from '../../../../test/db-helper';
import {
	blocklist,
	downloadClients,
	downloadHistory,
	downloadQueue,
	episodeFiles,
	episodes,
	rootFolders,
	seasons,
	series,
	settings
} from '#lib/server/db/schema.js';
import { makeGrabDecisionContext } from '../../../../test/fixtures/filters';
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
const { grabDecisionPipeline } = await import('#lib/server/filters/GrabDecisionPipeline.js');
const { invalidateFileManagementCache, setFileManagementSettings } =
	await import('#lib/server/settings/file-management.js');

const USENET_CLIENT_ID = 'dc-partial-usenet';
const TORRENT_CLIENT_ID = 'dc-partial-torrent';
const TV_ROOT_FOLDER_ID = 'rf-partial-tv';
const PACK_TITLE = 'Example.Show.S01.1080p.WEB-DL-GROUP';
const MB = 1024 * 1024;

type QueueRow = typeof downloadQueue.$inferSelect;

type ImportJobResult = {
	success: boolean;
	error?: string;
	importedFiles: Array<{ sourcePath: string; destPath?: string; transferMode?: string }>;
	failedFiles: Array<{ sourcePath: string; error?: string }>;
};

type ImportSeries = (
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

describe('ImportService usenet source cleanup after a partial season pack import', () => {
	let workDir: string;
	let tvRootDir: string;
	let downloadDir: string;
	let service: ReturnType<typeof ImportService.getInstance>;
	let cleanupUsenetSource: MockInstance<(sourcePath: string) => Promise<void>>;

	beforeEach(async () => {
		clearTestDb(testDb);
		testDb.db.delete(downloadHistory).run();
		testDb.db.delete(blocklist).run();
		testDb.db.delete(settings).run();
		invalidateFileManagementCache();
		markImported.mockReset();
		markFailed.mockReset();
		extractMediaInfo.mockReset().mockResolvedValue(MEDIA_INFO);

		workDir = await mkdtemp(join(tmpdir(), 'cinephage-partial-'));
		tvRootDir = join(workDir, 'library', 'tv');
		await mkdir(tvRootDir, { recursive: true });
		await testDb.db
			.insert(rootFolders)
			.values({ id: TV_ROOT_FOLDER_ID, name: 'TV', path: tvRootDir, mediaType: 'tv' });

		// The folder the download client completed the pack into. As deep as a
		// real one: the cleanup refuses anything that looks like a base directory.
		downloadDir = join(workDir, 'downloads', 'complete', 'tv', PACK_TITLE);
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

	/** A series whose season 1 has exactly the given episodes. */
	async function seedSeries(episodeNumbers: number[]) {
		const seriesId = randomUUID();
		await testDb.db.insert(series).values({
			id: seriesId,
			tmdbId: 7001,
			title: 'Example Show',
			year: 2024,
			path: 'Example Show (2024)',
			rootFolderId: TV_ROOT_FOLDER_ID,
			seasonFolder: true
		});
		await testDb.db.insert(seasons).values({ seriesId, seasonNumber: 1 });
		const episodeRows: Array<typeof episodes.$inferSelect> = [];
		for (const episodeNumber of episodeNumbers) {
			const [row] = await testDb.db
				.insert(episodes)
				.values({
					seriesId,
					seasonNumber: 1,
					episodeNumber,
					title: `Episode ${episodeNumber}`,
					hasFile: false
				})
				.returning();
			episodeRows.push(row);
		}
		return { seriesId, episodeRows };
	}

	/** A sparse file: the size counts, the content does not. */
	async function createFile(path: string, sizeMb: number): Promise<string> {
		await mkdir(dirname(path), { recursive: true });
		await writeFile(path, Buffer.alloc(1, 1));
		await truncate(path, sizeMb * MB);
		return path;
	}

	function addVideo(relativePath: string, sizeMb: number): Promise<string> {
		return createFile(join(downloadDir, relativePath), sizeMb);
	}

	function addEpisode(episodeNumber: number, sizeMb: number) {
		const episode = String(episodeNumber).padStart(2, '0');
		return addVideo(`Example.Show.S01E${episode}.1080p.WEB-DL-GROUP.mkv`, sizeMb);
	}

	/** The pack as a finished usenet download, unless the values say otherwise. */
	async function seedPackQueueItem(
		seriesId: string,
		values: Partial<typeof downloadQueue.$inferInsert> = {}
	) {
		const id = randomUUID();
		await testDb.db.insert(downloadQueue).values({
			id,
			downloadClientId: USENET_CLIENT_ID,
			downloadId: `SABnzbd_nzo_${id.slice(0, 8)}`,
			protocol: 'usenet',
			status: 'completed',
			outputPath: downloadDir,
			title: PACK_TITLE,
			seriesId,
			seasonNumber: 1,
			...values
		} as typeof downloadQueue.$inferInsert);
		const [row] = await testDb.db.select().from(downloadQueue).where(eq(downloadQueue.id, id));
		return row;
	}

	/** A first import attempt that ran before the files were visible. */
	async function seedFailedHistory(queueItem: QueueRow) {
		await testDb.db.insert(downloadHistory).values({
			downloadClientId: queueItem.downloadClientId,
			downloadId: queueItem.downloadId,
			title: queueItem.title,
			protocol: queueItem.protocol,
			seriesId: queueItem.seriesId,
			status: 'failed',
			statusReason: 'No video files found in download',
			grabbedAt: queueItem.addedAt
		});
	}

	async function historyFor(queueItem: QueueRow) {
		return testDb.db
			.select()
			.from(downloadHistory)
			.where(eq(downloadHistory.downloadId, queueItem.downloadId));
	}

	function runImportSeries(
		queueItem: QueueRow,
		canMoveFiles: boolean,
		importOptions: Record<string, unknown> = {}
	) {
		const worker = new ImportWorker({
			queueItemId: queueItem.id,
			mediaType: 'episode',
			title: 'Example Show'
		});
		const run = (service as unknown as { importSeries: ImportSeries }).importSeries(
			queueItem,
			worker,
			importOptions,
			canMoveFiles
		);
		return { worker, run };
	}

	it('removes the source once every file of the pack is imported', async () => {
		const { seriesId } = await seedSeries([1, 2]);
		await addEpisode(1, 60);
		await addEpisode(2, 70);
		// Not candidates: a sample, bonus material and a non-video file.
		await addVideo('Sample/example.show.s01e01.sample.mkv', 20);
		await addVideo('Extras/Example.Show.S01.Interview.mkv', 80);
		await writeFile(join(downloadDir, 'example.show.s01.nfo'), 'nfo');
		const queueItem = await seedPackQueueItem(seriesId);

		const result = await runImportSeries(queueItem, true).run;

		expect(result.success).toBe(true);
		expect(result.importedFiles).toHaveLength(2);
		expect(result.failedFiles).toHaveLength(0);
		expect(cleanupUsenetSource.mock.calls.map(([path]) => path)).toEqual([downloadDir]);
		await cleanupUsenetSource.mock.results[0]!.value;
		expect(await exists(downloadDir)).toBe(false);

		const [history] = await historyFor(queueItem);
		expect(history.status).toBe('imported');
		expect(history.statusReason).toBeNull();
	});

	it('records where every imported file came from and went to', async () => {
		const { seriesId, episodeRows } = await seedSeries([1, 2]);
		const sources = [await addEpisode(1, 60), await addEpisode(2, 70)];
		// No episode for this one: it is not imported, so it is not listed.
		await addEpisode(3, 80);
		const queueItem = await seedPackQueueItem(seriesId);

		await runImportSeries(queueItem, true).run;

		const files = await testDb.db.select().from(episodeFiles);
		const [history] = await historyFor(queueItem);
		expect(history.importedFiles).toHaveLength(2);
		for (const [i, sourcePath] of sources.entries()) {
			const episodeId = episodeRows[i].id;
			const file = files.find((row) => row.episodeIds?.includes(episodeId))!;
			expect(history.importedFiles).toContainEqual({
				sourcePath,
				destPath: join(tvRootDir, 'Example Show (2024)', file.relativePath),
				fileId: file.id,
				episodeIds: [episodeId]
			});
		}
	});

	it('cleans the source when only files without a library episode failed', async () => {
		// The library knows two episodes; the pack brings two extras as well.
		const { seriesId } = await seedSeries([1, 2]);
		await addEpisode(1, 60);
		await addEpisode(2, 70);
		const leftBehind = [await addEpisode(3, 80), await addEpisode(4, 90)];
		const queueItem = await seedPackQueueItem(seriesId);

		const { worker, run } = runImportSeries(queueItem, true);
		const result = await run;

		expect(result.success).toBe(true);
		expect(result.importedFiles).toHaveLength(2);
		expect(result.failedFiles.map((file) => file.sourcePath).sort()).toEqual(leftBehind);

		// These are not transfer failures: as before, the folder goes.
		expect(cleanupUsenetSource.mock.calls.map(([path]) => path)).toEqual([downloadDir]);
		await cleanupUsenetSource.mock.results[0]!.value;
		expect(await exists(downloadDir)).toBe(false);

		expect(markImported).toHaveBeenCalledWith(
			queueItem.id,
			join(tvRootDir, 'Example Show (2024)'),
			'usenet'
		);
		expect(markFailed).not.toHaveBeenCalled();

		const history = await historyFor(queueItem);
		expect(history).toHaveLength(1);
		expect(history[0].status).toBe('imported');
		expect(history[0].statusReason).toBe(
			'Imported 2 of 4 video files; 2 had no matching episode: ' +
				'Example.Show.S01E03.1080p.WEB-DL-GROUP.mkv, Example.Show.S01E04.1080p.WEB-DL-GROUP.mkv'
		);
		expect(
			worker.logs.some(
				(entry) => entry.level === 'warn' && entry.message === history[0].statusReason
			)
		).toBe(true);
	});

	it('cleans up after one unmatched extra but lists it in the history', async () => {
		const { seriesId } = await seedSeries([1, 2]);
		await addEpisode(1, 60);
		await addEpisode(2, 70);
		const extra = await addEpisode(3, 80);
		const queueItem = await seedPackQueueItem(seriesId);

		const result = await runImportSeries(queueItem, true).run;

		expect(result.success).toBe(true);
		expect(result.importedFiles).toHaveLength(2);
		expect(result.failedFiles.map((file) => file.sourcePath)).toEqual([extra]);
		expect(cleanupUsenetSource.mock.calls.map(([path]) => path)).toEqual([downloadDir]);
		await cleanupUsenetSource.mock.results[0]!.value;
		expect(await exists(downloadDir)).toBe(false);

		const [history] = await historyFor(queueItem);
		expect(history.statusReason).toBe(
			'Imported 2 of 3 video files; 1 had no matching episode: ' +
				'Example.Show.S01E03.1080p.WEB-DL-GROUP.mkv'
		);
	});

	it('keeps the source whatever the reason a file failed for', async () => {
		// Both files match an episode; ffprobe cannot read the second one.
		const { seriesId } = await seedSeries([1, 2]);
		await addEpisode(1, 60);
		const unreadable = await addEpisode(2, 70);
		extractMediaInfo.mockImplementation(async (path: string) =>
			path === unreadable ? null : MEDIA_INFO
		);
		const queueItem = await seedPackQueueItem(seriesId);

		const result = await runImportSeries(queueItem, true).run;

		expect(result.success).toBe(true);
		expect(result.importedFiles).toHaveLength(1);
		expect(result.failedFiles).toEqual([
			expect.objectContaining({
				sourcePath: unreadable,
				error: 'Media validation failed: ffprobe could not read the file'
			})
		]);
		expect(cleanupUsenetSource).not.toHaveBeenCalled();
		expect(await exists(unreadable)).toBe(true);
		const [history] = await historyFor(queueItem);
		expect(history.statusReason).toBe(
			`Imported 1 of 2 video files; 1 could not be imported - download folder kept: ${downloadDir}`
		);
	});

	it('lists an unmatched extra in the history when the import converts a failed row', async () => {
		const { seriesId } = await seedSeries([1]);
		await addEpisode(1, 60);
		await addEpisode(2, 70);
		const queueItem = await seedPackQueueItem(seriesId);
		await seedFailedHistory(queueItem);

		const result = await runImportSeries(queueItem, true).run;

		expect(result.importedFiles).toHaveLength(1);
		expect(result.failedFiles).toHaveLength(1);
		expect(cleanupUsenetSource.mock.calls.map(([path]) => path)).toEqual([downloadDir]);
		await cleanupUsenetSource.mock.results[0]!.value;
		const history = await historyFor(queueItem);
		expect(history).toHaveLength(1);
		expect(history[0].status).toBe('imported');
		expect(history[0].statusReason).toBe(
			'Imported 1 of 2 video files; 1 had no matching episode: ' +
				'Example.Show.S01E02.1080p.WEB-DL-GROUP.mkv'
		);
	});

	it('counts a file the library already holds as delivered', async () => {
		const { seriesId, episodeRows } = await seedSeries([1, 2]);
		// Episode 1 is already in the library with identical content: the
		// row, and the file it describes.
		const relativePath = 'Season 01/Example Show (2024) - S01E01 - Episode 1.mkv';
		await createFile(join(tvRootDir, 'Example Show (2024)', relativePath), 60);
		await testDb.db.insert(episodeFiles).values({
			id: randomUUID(),
			seriesId,
			seasonNumber: 1,
			episodeIds: [episodeRows[0].id],
			relativePath,
			size: 60 * MB,
			mediaInfo: MEDIA_INFO
		});
		await addEpisode(1, 60);
		await addEpisode(2, 70);
		const queueItem = await seedPackQueueItem(seriesId);

		const result = await runImportSeries(queueItem, true).run;

		expect(result.failedFiles).toHaveLength(0);
		expect(result.importedFiles.map((file) => file.transferMode).sort()).toEqual([
			'move',
			'skip-duplicate'
		]);
		expect(cleanupUsenetSource.mock.calls.map(([path]) => path)).toEqual([downloadDir]);
		await cleanupUsenetSource.mock.results[0]!.value;
		expect(await exists(downloadDir)).toBe(false);
	});

	it('leaves the failure path alone when no file could be imported', async () => {
		const { seriesId } = await seedSeries([1, 2]);
		const unmatched = [await addEpisode(3, 80), await addEpisode(4, 90)];
		const queueItem = await seedPackQueueItem(seriesId);

		const result = await runImportSeries(queueItem, true).run;

		expect(result.success).toBe(false);
		expect(result.error).toBe('Failed to import any episodes');
		expect(markFailed).toHaveBeenCalledWith(queueItem.id, 'Failed to import any episodes');
		expect(markImported).not.toHaveBeenCalled();
		expect(cleanupUsenetSource).not.toHaveBeenCalled();
		for (const path of unmatched) {
			expect(await exists(path)).toBe(true);
		}
		expect(await historyFor(queueItem)).toHaveLength(0);
	});

	it('cleans the source for unmatched extras when the monitor runs the import', async () => {
		// Everything at its default except the free-space floor, so the
		// test does not depend on the disk it runs on.
		await setFileManagementSettings(fileManagementSchema.parse({ minimumFreeSpaceGb: 0 }));
		const { seriesId } = await seedSeries([1, 2]);
		await addEpisode(1, 60);
		await addEpisode(2, 70);
		await addEpisode(3, 80);
		await addEpisode(4, 90);
		const queueItem = await seedPackQueueItem(seriesId);

		const result = await service.processImport(queueItem.id);

		expect(result.success).toBe(true);
		expect(result.importedFiles).toHaveLength(2);
		expect(result.failedFiles).toHaveLength(2);
		expect(cleanupUsenetSource.mock.calls.map(([path]) => path)).toEqual([downloadDir]);
		await cleanupUsenetSource.mock.results[0]!.value;
		expect(await exists(downloadDir)).toBe(false);
		const [history] = await historyFor(queueItem);
		expect(history.statusReason).toBe(
			'Imported 2 of 4 video files; 2 had no matching episode: ' +
				'Example.Show.S01E03.1080p.WEB-DL-GROUP.mkv, Example.Show.S01E04.1080p.WEB-DL-GROUP.mkv'
		);
	});

	// A release that brings nothing of what it was grabbed for must not be
	// grabbed again (#653), whatever else is in the download.
	describe('delivery of the wanted episodes next to files without an episode', () => {
		/** Grabbed by the missing search for episode 1; the library knows 1 and 2. */
		async function seedGrabForEpisode1() {
			const { seriesId, episodeRows } = await seedSeries([1, 2]);
			const queueItem = await seedPackQueueItem(seriesId, {
				episodeIds: [episodeRows[0].id],
				isAutomatic: true
			});
			// The row leaves the active queue as in the real markImported().
			markImported.mockImplementation(async (id: string) => {
				await testDb.db
					.update(downloadQueue)
					.set({ status: 'imported' })
					.where(eq(downloadQueue.id, id));
			});
			return { seriesId, wantedId: episodeRows[0].id, queueItem };
		}

		/** What the grab pipeline says when the next search finds the same release. */
		function offerAgain(seriesId: string, wantedId: string) {
			return grabDecisionPipeline.evaluate(
				makeGrabDecisionContext({
					release: {
						title: PACK_TITLE,
						size: 200 * MB,
						indexerName: 'example',
						protocol: 'usenet'
					},
					target: { type: 'season', seriesId, seasonNumber: 1, episodeIds: [wantedId] }
				})
			);
		}

		it('blocklists a release without a wanted episode despite an unmatched file', async () => {
			const { seriesId, wantedId, queueItem } = await seedGrabForEpisode1();
			await addEpisode(2, 70);
			await addEpisode(3, 80);

			const result = await runImportSeries(queueItem, true).run;

			expect(result.success).toBe(true);
			expect(result.importedFiles).toHaveLength(1);
			expect(result.failedFiles).toHaveLength(1);
			expect(markImported).toHaveBeenCalledOnce();
			// The unmatched file is cleaned up and listed as for any other release.
			await cleanupUsenetSource.mock.results[0]!.value;
			expect(await exists(downloadDir)).toBe(false);
			const [history] = await historyFor(queueItem);
			expect(history.statusReason).toContain(
				'1 had no matching episode: Example.Show.S01E03.1080p.WEB-DL-GROUP.mkv'
			);

			const [wanted] = await testDb.db.select().from(episodes).where(eq(episodes.id, wantedId));
			expect(wanted.hasFile).toBe(false);
			const again = await offerAgain(seriesId, wantedId);
			expect(again).toMatchObject({ accepted: false, rejectionType: 'blocklisted' });
			const entries = await testDb.db.select().from(blocklist);
			expect(entries).toHaveLength(1);
			expect(entries[0]).toMatchObject({ reason: 'bad_release', episodeIds: [wantedId] });
			expect(history.statusReason).toContain('did not contain any of the 1 requested episodes');
		});

		it('does not blocklist when the wanted episode is there', async () => {
			const { queueItem } = await seedGrabForEpisode1();
			await addEpisode(1, 60);
			await addEpisode(3, 80);

			const result = await runImportSeries(queueItem, true).run;

			expect(result.importedFiles).toHaveLength(1);
			expect(await testDb.db.select().from(blocklist)).toHaveLength(0);
			await cleanupUsenetSource.mock.results[0]!.value;
			expect(await exists(downloadDir)).toBe(false);
		});

		it('does not judge the release while a file failed for another reason', async () => {
			const { seriesId, wantedId, queueItem } = await seedGrabForEpisode1();
			// The wanted episode is there, but ffprobe cannot read it.
			const unreadable = await addEpisode(1, 60);
			await addEpisode(2, 70);
			await addEpisode(3, 80);
			extractMediaInfo.mockImplementation(async (path: string) =>
				path === unreadable ? null : MEDIA_INFO
			);

			const result = await runImportSeries(queueItem, true).run;

			expect(result.importedFiles).toHaveLength(1);
			expect(result.failedFiles).toHaveLength(2);
			expect(await testDb.db.select().from(blocklist)).toHaveLength(0);
			expect((await offerAgain(seriesId, wantedId)).accepted).toBe(true);
			expect(cleanupUsenetSource).not.toHaveBeenCalled();
			expect(await exists(unreadable)).toBe(true);
		});

		it('leaves a download with only unmatched files to the failure path', async () => {
			const { queueItem } = await seedGrabForEpisode1();
			const unmatched = await addEpisode(3, 80);

			const result = await runImportSeries(queueItem, true).run;

			expect(result.success).toBe(false);
			expect(markFailed).toHaveBeenCalledWith(queueItem.id, 'Failed to import any episodes');
			expect(await testDb.db.select().from(blocklist)).toHaveLength(0);
			expect(cleanupUsenetSource).not.toHaveBeenCalled();
			expect(await exists(unmatched)).toBe(true);
		});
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
				// The library symlinks point into the download folder.
				name: 'a usenet download in symlink mode',
				queueValues: {},
				canMoveFiles: true,
				importOptions: { effectiveImportMode: ImportMode.Symlink },
				protocol: 'usenet'
			}
		];

		it.each(modes)(
			'lists the unmatched extra of $name in the history without claiming to have kept a folder',
			async ({ queueValues, canMoveFiles, importOptions, protocol }) => {
				const { seriesId } = await seedSeries([1]);
				await addEpisode(1, 60);
				const unmatched = await addEpisode(2, 70);
				const queueItem = await seedPackQueueItem(seriesId, queueValues);

				const result = await runImportSeries(queueItem, canMoveFiles, importOptions).run;

				expect(result.success).toBe(true);
				expect(result.importedFiles).toHaveLength(1);
				expect(result.failedFiles).toHaveLength(1);
				expect(cleanupUsenetSource).not.toHaveBeenCalled();
				expect(await exists(unmatched)).toBe(true);
				expect(markImported).toHaveBeenCalledWith(queueItem.id, expect.any(String), protocol);
				const [history] = await historyFor(queueItem);
				expect(history.statusReason).toBe(
					'Imported 1 of 2 video files; 1 had no matching episode: ' +
						'Example.Show.S01E02.1080p.WEB-DL-GROUP.mkv'
				);
			}
		);

		it.each(modes)(
			'does not delete the folder of $name after a complete import either',
			async ({ queueValues, canMoveFiles, importOptions }) => {
				const { seriesId } = await seedSeries([1, 2]);
				await addEpisode(1, 60);
				await addEpisode(2, 70);
				const queueItem = await seedPackQueueItem(seriesId, queueValues);

				const result = await runImportSeries(queueItem, canMoveFiles, importOptions).run;

				expect(result.importedFiles).toHaveLength(2);
				expect(result.failedFiles).toHaveLength(0);
				expect(cleanupUsenetSource).not.toHaveBeenCalled();
				expect(await exists(downloadDir)).toBe(true);
				const [history] = await historyFor(queueItem);
				expect(history.statusReason).toBeNull();
			}
		);

		it('leaves the files the library symlinks point at where they are', async () => {
			const { seriesId } = await seedSeries([1]);
			const linked = await addEpisode(1, 60);
			await addEpisode(2, 70);
			const queueItem = await seedPackQueueItem(seriesId);

			const result = await runImportSeries(queueItem, true, {
				effectiveImportMode: ImportMode.Symlink
			}).run;

			expect(result.importedFiles.map((file) => file.transferMode)).toEqual(['symlink']);
			expect((await lstat(result.importedFiles[0].destPath!)).isSymbolicLink()).toBe(true);
			expect(await exists(linked)).toBe(true);
		});
	});
});
