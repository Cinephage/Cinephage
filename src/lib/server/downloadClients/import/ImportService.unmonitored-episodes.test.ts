/**
 * An automatic search takes a season pack for the episodes that are monitored.
 * What the pack brings for the others does not replace the files they have.
 *
 * Real files, database, blocklist and download monitor; the probe, the search
 * and the notifications are stubs.
 */

import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { randomUUID } from 'node:crypto';
import { access, mkdir, mkdtemp, readFile, rm, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { eq } from 'drizzle-orm';
import { createTestDb, clearTestDb, type TestDatabase } from '../../../../test/db-helper';
import {
	blocklist,
	deadDownloadSearches,
	downloadClients,
	downloadHistory,
	downloadQueue,
	episodeFiles,
	episodes,
	monitoringSettings,
	rootFolders,
	seasons,
	series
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

vi.mock('../DownloadClientManager', () => ({
	getDownloadClientManager: () => ({
		getClientInstance: vi.fn().mockResolvedValue(undefined),
		getEnabledClients: vi.fn().mockResolvedValue([])
	})
}));

const extractMediaInfo = vi.fn();
vi.mock('#lib/server/library/media-info.js', async (importOriginal) => ({
	...(await importOriginal<typeof import('#lib/server/library/media-info.js')>()),
	mediaInfoService: {
		extractMediaInfo: (path: string) => extractMediaInfo(path)
	}
}));

const searchBulkEpisodes = vi.fn();
vi.mock('#lib/server/library/searchOnAdd/index.js', () => ({
	searchOnAdd: { searchBulkEpisodes }
}));

const { invalidateRootFolderPathCache } = await import('#lib/server/filesystem/path-guard.js');
const { ImportService } = await import('./ImportService');
const { getDownloadMonitor } = await import('../monitoring/DownloadMonitorService');
const { ImportWorker } = await import('#lib/server/workers/ImportWorker.js');

const CLIENT_ID = 'dc-unmonitored';
const PACK = 'Test.Show.S01.2160p.WEB.h265-NEW';
const NEW_SIZE = 60 * 1024 * 1024;

type QueueRow = typeof downloadQueue.$inferSelect;

interface EpisodePlan {
	monitored: boolean;
	/** Whether the library has a file, `strm` for a streaming placeholder. */
	file: boolean | 'strm';
}

const on = (file: EpisodePlan['file'] = true): EpisodePlan => ({ monitored: true, file });
const off = (file: EpisodePlan['file'] = true): EpisodePlan => ({ monitored: false, file });

describe('ImportService and the files of unmonitored episodes', () => {
	let baseDir: string;
	let downloadDir: string;
	let seriesId: string;
	let episodeIds: string[];
	let cleanupUsenetSource: MockInstance<(sourcePath: string) => Promise<void>>;

	beforeEach(async () => {
		clearTestDb(testDb);
		for (const table of [blocklist, downloadHistory, deadDownloadSearches, monitoringSettings]) {
			testDb.db.delete(table).run();
		}
		extractMediaInfo
			.mockReset()
			.mockResolvedValue({ videoCodec: 'hevc', width: 1920, height: 1080 });
		searchBulkEpisodes.mockReset().mockResolvedValue({ results: [], summary: { grabbed: 0 } });
		baseDir = await mkdtemp(join(tmpdir(), 'cinephage-unmonitored-'));
		// As deep as a real one: the cleanup refuses to delete anything shorter.
		downloadDir = join(baseDir, 'downloads', 'complete', PACK);
		cleanupUsenetSource = vi.spyOn(
			ImportService.prototype as unknown as {
				cleanupUsenetSource: (sourcePath: string) => Promise<void>;
			},
			'cleanupUsenetSource'
		);
		await testDb.db
			.insert(rootFolders)
			.values({ id: 'rf-tv', name: 'TV', path: join(baseDir, 'tv'), mediaType: 'tv' });
		await testDb.db.insert(downloadClients).values({
			id: CLIENT_ID,
			name: 'client',
			implementation: 'sabnzbd',
			enabled: true,
			host: 'localhost',
			port: 8080,
			useSsl: false
		});
		invalidateRootFolderPathCache();
		ImportService.resetInstance();
	});

	afterEach(async () => {
		cleanupUsenetSource.mockRestore();
		await rm(baseDir, { recursive: true, force: true });
	});

	const libraryPath = (relativePath: string) =>
		join(baseDir, 'tv', 'Test Show (2026)', relativePath);
	const oldName = (episodeNumber: number, extension = 'mkv') =>
		`Season 01/Old E0${episodeNumber}.${extension}`;

	const exists = (path: string) =>
		access(path).then(
			() => true,
			() => false
		);

	async function seedShow(
		plan: EpisodePlan[],
		{ seriesMonitored = true, seasonMonitored = true } = {}
	) {
		seriesId = randomUUID();
		episodeIds = [];
		await testDb.db.insert(series).values({
			id: seriesId,
			tmdbId: 43,
			title: 'Test Show',
			year: 2026,
			path: 'Test Show (2026)',
			rootFolderId: 'rf-tv',
			monitored: seriesMonitored,
			seasonFolder: true
		});
		const seasonId = randomUUID();
		await testDb.db
			.insert(seasons)
			.values({ id: seasonId, seriesId, seasonNumber: 1, monitored: seasonMonitored });
		for (const [index, { monitored, file }] of plan.entries()) {
			const id = randomUUID();
			episodeIds.push(id);
			await testDb.db.insert(episodes).values({
				id,
				seriesId,
				seasonId,
				seasonNumber: 1,
				episodeNumber: index + 1,
				title: 'Episode',
				monitored,
				hasFile: file === true
			});
			if (!file) continue;
			const relativePath = oldName(index + 1, file === 'strm' ? 'strm' : 'mkv');
			await mkdir(dirname(libraryPath(relativePath)), { recursive: true });
			await writeFile(libraryPath(relativePath), 'old');
			await testDb.db.insert(episodeFiles).values({
				id: `old-${index + 1}`,
				seriesId,
				seasonNumber: 1,
				episodeIds: [id],
				relativePath,
				size: 3,
				dateAdded: '2026-01-01T00:00:00.000Z'
			});
		}
	}

	/** Download the files and import them; grabbed for every episode unless told otherwise. */
	async function importPack(
		names: string[],
		overrides: Partial<typeof downloadQueue.$inferInsert> = {}
	) {
		await mkdir(downloadDir, { recursive: true });
		for (const name of names) {
			await writeFile(join(downloadDir, `Test.Show.${name}.mkv`), 'new');
			await truncate(join(downloadDir, `Test.Show.${name}.mkv`), NEW_SIZE);
		}
		const id = randomUUID();
		await testDb.db.insert(downloadQueue).values({
			id,
			downloadClientId: CLIENT_ID,
			downloadId: 'dl-1',
			title: PACK,
			protocol: 'usenet',
			status: 'importing',
			isAutomatic: true,
			grabReason: 'upgrade',
			outputPath: downloadDir,
			seriesId,
			seasonNumber: 1,
			episodeIds,
			...overrides
		});
		return runImport(id);
	}

	async function runImport(id: string) {
		const load = async () =>
			(await testDb.db.select().from(downloadQueue).where(eq(downloadQueue.id, id)))[0];
		const worker = new ImportWorker({ queueItemId: id, mediaType: 'episode', title: 'Test Show' });
		const result = await (
			ImportService.getInstance() as unknown as {
				importSeries: (
					queueItem: QueueRow,
					worker: InstanceType<typeof ImportWorker>,
					importOptions: Record<string, unknown>,
					canMoveFiles: boolean
				) => Promise<{
					success: boolean;
					failureReason?: string;
					importedFiles: unknown[];
					failedFiles: unknown[];
				}>;
			}
		).importSeries(await load(), worker, {}, true);
		await Promise.all(cleanupUsenetSource.mock.results.map((call) => call.value));
		await (getDownloadMonitor() as unknown as { lastResearch: Promise<void> }).lastResearch;
		return {
			result,
			row: await load(),
			history: await testDb.db.select().from(downloadHistory),
			blocked: await testDb.db.select().from(blocklist)
		};
	}

	const fileRows = () => testDb.db.select().from(episodeFiles);
	const filesOf = async (episodeNumber: number) =>
		(await fileRows()).filter((file) => file.episodeIds?.includes(episodeIds[episodeNumber - 1]));

	async function expectKept(episodeNumber: number, before: Awaited<ReturnType<typeof fileRows>>) {
		const old = before.filter((file) => file.id === `old-${episodeNumber}`);
		expect(old).toHaveLength(1);
		expect(await filesOf(episodeNumber)).toEqual(old);
		expect(await readFile(libraryPath(old[0].relativePath), 'utf8')).toBe('old');
	}

	async function expectReplaced(episodeNumber: number) {
		const files = await filesOf(episodeNumber);
		expect(files).toHaveLength(1);
		expect(files[0].id).not.toBe(`old-${episodeNumber}`);
		expect(files[0].size).toBe(NEW_SIZE);
		expect(await exists(libraryPath(files[0].relativePath))).toBe(true);
		expect(await exists(libraryPath(oldName(episodeNumber)))).toBe(false);
	}

	it('replaces the file of the monitored episode only', async () => {
		await seedShow([on(), off()]);
		const before = await fileRows();

		const { result, row, history, blocked } = await importPack(['S01E01', 'S01E02']);

		await expectReplaced(1);
		await expectKept(2, before);
		expect(result).toMatchObject({ success: true, failedFiles: [] });
		expect(result.importedFiles).toHaveLength(1);
		expect(row).toMatchObject({ status: 'imported', importFailed: false, errorMessage: null });
		expect(history).toHaveLength(1);
		expect(history[0]).toMatchObject({
			status: 'imported',
			statusReason:
				'1 of 2 files not imported: their episodes are not monitored and already have a file:' +
				' Test.Show.S01E02.mkv'
		});
		expect(blocked).toHaveLength(0);
		expect(searchBulkEpisodes).not.toHaveBeenCalled();
		// Nothing in it is still wanted, so the folder goes as after any import.
		expect(await exists(downloadDir)).toBe(false);
	});

	it('leaves the row alone when the library has the very same file', async () => {
		await seedShow([on(), off()]);
		await truncate(libraryPath(oldName(2)), NEW_SIZE);
		await testDb.db
			.update(episodeFiles)
			.set({ size: NEW_SIZE, infoHash: 'same' })
			.where(eq(episodeFiles.id, 'old-2'));
		const before = await filesOf(2);

		const { row } = await importPack(['S01E01', 'S01E02'], { infoHash: 'same' });

		expect(row.status).toBe('imported');
		expect(await filesOf(2)).toEqual(before);
	});

	describe('an unmonitored episode whose row has lost its file', () => {
		it('gets the file of the pack, which is the only copy', async () => {
			await seedShow([on(), off()]);
			await rm(libraryPath(oldName(2)));

			const { result, row, history } = await importPack(['S01E01', 'S01E02']);

			await expectReplaced(1);
			await expectReplaced(2);
			expect(result.importedFiles).toHaveLength(2);
			expect(row).toMatchObject({ status: 'imported', errorMessage: null });
			expect(history[0]).toMatchObject({ status: 'imported', statusReason: null });
			expect(await exists(downloadDir)).toBe(false);
		});

		it('gets it as well when no episode of the pack is monitored', async () => {
			await seedShow([off(), off()]);
			await rm(libraryPath(oldName(2)));
			const before = await fileRows();

			const { row } = await importPack(['S01E01', 'S01E02']);

			await expectKept(1, before);
			await expectReplaced(2);
			expect(row.status).toBe('imported');
		});

		it('gets it as well when the library file is empty', async () => {
			await seedShow([on(), off()]);
			await truncate(libraryPath(oldName(2)), 0);

			await importPack(['S01E01', 'S01E02']);

			await expectReplaced(2);
		});

		it('gets it as well when the folder of the series is gone', async () => {
			await seedShow([on(), off()]);
			await rm(libraryPath(''), { recursive: true });
			await mkdir(join(baseDir, 'tv', 'Another Show (2020)'));

			await importPack(['S01E01', 'S01E02']);

			await expectReplaced(2);
		});

		// Every row of the episode is asked, not the first one alone.
		it.each(['first', 'last'])(
			'is left alone when another row of the episode has its file: the row without one comes %s',
			async (place) => {
				await seedShow([on(), off()]);
				const [row] = await filesOf(2);
				await testDb.db.delete(episodeFiles).where(eq(episodeFiles.id, row.id));
				const stale = { ...row, id: 'stale-2', relativePath: 'Season 01/Gone E02.mkv' };
				for (const entry of place === 'first' ? [stale, row] : [row, stale]) {
					await testDb.db.insert(episodeFiles).values(entry);
				}
				const before = await filesOf(2);

				await importPack(['S01E01', 'S01E02']);

				expect(await filesOf(2)).toEqual(before);
				expect(await readFile(libraryPath(oldName(2)), 'utf8')).toBe('old');
			}
		);

		// The import writes below the root folder with the `..` of its path taken
		// out, and the folder is asked the same way.
		it('gets it as well when the path of the root folder leads through a folder that is gone', async () => {
			await seedShow([on(), off()]);
			await testDb.db
				.update(rootFolders)
				.set({ path: `${baseDir}/gone/../tv` })
				.where(eq(rootFolders.id, 'rf-tv'));
			invalidateRootFolderPathCache();
			await rm(libraryPath(oldName(2)));

			await importPack(['S01E01', 'S01E02']);

			await expectReplaced(2);
		});

		// A share that is not mounted: the library folder is empty or not there when
		// the import starts. The row is believed then, as the scan believes it, also
		// for the second file, when the import has put the first one into the folder.
		it.each(['empty', 'not there'])(
			'is left alone when the library folder is %s',
			async (state) => {
				await seedShow([on(), off(), off()]);
				await rm(join(baseDir, 'tv'), { recursive: true });
				if (state === 'empty') await mkdir(join(baseDir, 'tv'));
				const before = await fileRows();

				const { result } = await importPack(['S01E01', 'S01E02', 'S01E03']);

				expect(await filesOf(2)).toEqual(before.filter((file) => file.id === 'old-2'));
				expect(await filesOf(3)).toEqual(before.filter((file) => file.id === 'old-3'));
				expect(result.importedFiles).toHaveLength(1);
			}
		);

		// One row is enough there, also for a file of two episodes: imported onto
		// the mount point, it would cost the row of the file that is on the share.
		it('is left alone on the word of one row when the library folder is empty', async () => {
			await seedShow([on(), off(), off(false)]);
			await rm(join(baseDir, 'tv'), { recursive: true });
			await mkdir(join(baseDir, 'tv'));
			const before = await fileRows();

			const { result } = await importPack(['S01E01', 'S01E02E03']);

			expect(await filesOf(2)).toEqual(before.filter((file) => file.id === 'old-2'));
			expect(await filesOf(3)).toHaveLength(0);
			expect(result.importedFiles).toHaveLength(1);
		});

		// Nothing is known about an empty library folder, but there is no row to believe.
		it('control: an episode without a row is imported into an empty library folder', async () => {
			await seedShow([on(false), off(false)]);

			const { result } = await importPack(['S01E01', 'S01E02']);

			expect(result.importedFiles).toHaveLength(2);
			await expectReplaced(2);
		});

		it('control: keeps a file that is not of the recorded size', async () => {
			await seedShow([on(), off()]);
			await testDb.db.update(episodeFiles).set({ size: 999 }).where(eq(episodeFiles.id, 'old-2'));
			const before = await fileRows();

			await importPack(['S01E01', 'S01E02']);

			await expectKept(2, before);
		});
	});

	it.each<[string, Partial<typeof downloadQueue.$inferInsert>]>([
		['picked by hand', { isAutomatic: false, grabReason: null }],
		['found by a search the user started', { isAutomatic: true, grabReason: 'manual' }]
	])('replaces both files with a pack %s', async (_label, queue) => {
		await seedShow([on(), off()]);
		const { row } = await importPack(['S01E01', 'S01E02'], queue);
		expect(row.status).toBe('imported');
		await expectReplaced(1);
		await expectReplaced(2);
	});

	describe('a file of two episodes', () => {
		it('is imported when one of them is monitored', async () => {
			await seedShow([on(), off()]);
			const { result } = await importPack(['S01E01E02']);
			expect(result.success).toBe(true);
			const files = await fileRows();
			expect(files).toHaveLength(1);
			expect(files[0].episodeIds).toEqual(episodeIds);
		});

		// Left alone, it was the only copy of the third episode and went with the
		// download folder.
		it('is imported when neither is monitored and one of them has no file', async () => {
			await seedShow([on(), off(), off(false)]);
			const { row } = await importPack(['S01E01', 'S01E02E03']);
			expect(row.status).toBe('imported');
			await expectReplaced(1);
			await expectReplaced(2);
			const files = await filesOf(3);
			expect(files).toEqual(await filesOf(2));
			expect(files[0].episodeIds).toEqual(episodeIds.slice(1));
			expect(await exists(libraryPath(files[0].relativePath))).toBe(true);
			expect(await exists(downloadDir)).toBe(false);
		});

		it('is left alone when neither is monitored and both have a file', async () => {
			await seedShow([on(), off(), off()]);
			const before = await fileRows();
			const { row, history } = await importPack(['S01E01', 'S01E02E03']);
			expect(row.status).toBe('imported');
			await expectReplaced(1);
			await expectKept(2, before);
			await expectKept(3, before);
			expect(history[0].statusReason).toContain('Test.Show.S01E02E03.mkv');
			expect(await exists(downloadDir)).toBe(false);
		});

		it('is imported when neither is monitored and neither has a file', async () => {
			await seedShow([on(), off(false), off(false)]);
			const { row } = await importPack(['S01E01', 'S01E02E03']);
			expect(row.status).toBe('imported');
			const files = await filesOf(3);
			expect(files).toHaveLength(1);
			expect(files).toEqual(await filesOf(2));
			expect(await exists(libraryPath(files[0].relativePath))).toBe(true);
		});

		it('is left alone as the only file of the pack when both have a file', async () => {
			await seedShow([off(), off(), off()]);
			const before = await fileRows();
			const { row } = await importPack(['S01E02E03']);
			expect(row.status).toBe('failed');
			await expectKept(2, before);
			await expectKept(3, before);
			expect(await exists(join(downloadDir, 'Test.Show.S01E02E03.mkv'))).toBe(true);
		});

		it('is left alone when one library file holds both episodes', async () => {
			await seedShow([on(), off(), off(false)]);
			await testDb.db
				.update(episodeFiles)
				.set({ episodeIds: episodeIds.slice(1) })
				.where(eq(episodeFiles.id, 'old-2'));
			const before = await fileRows();
			const { row } = await importPack(['S01E01', 'S01E02E03']);
			expect(row.status).toBe('imported');
			await expectReplaced(1);
			await expectKept(2, before);
			expect(await filesOf(3)).toEqual(await filesOf(2));
		});

		// The row of the third episode has outlived its file: the pack has the only copy.
		it('is imported when one of them has a row and no file on disk', async () => {
			await seedShow([on(), off(), off()]);
			await rm(libraryPath(oldName(3)));
			const { row } = await importPack(['S01E01', 'S01E02E03']);
			expect(row.status).toBe('imported');
			await expectReplaced(2);
			const files = await filesOf(3);
			expect(files).toEqual(await filesOf(2));
			expect(files[0].episodeIds).toEqual(episodeIds.slice(1));
			expect(await exists(downloadDir)).toBe(false);
		});
	});

	it.each([false, 'strm'] as const)(
		'imports an unmonitored episode without a real file (%s)',
		async (file) => {
			await seedShow([on(), off(file)]);
			const { row } = await importPack(['S01E01', 'S01E02']);
			expect(row.status).toBe('imported');
			const files = await filesOf(2);
			expect(files).toHaveLength(1);
			expect(files[0].size).toBe(NEW_SIZE);
		}
	);

	it('imports both files of an unmonitored episode that had none', async () => {
		await seedShow([on(), off(false)]);
		const { result } = await importPack(['S01E01', 'S01E02', 'S01E02.PROPER']);
		expect(result.importedFiles).toHaveLength(3);
	});

	describe('a later attempt at a file that is already where the import writes to', () => {
		/** A file as a scan lists it, at the path that an import of episode 2 has used. */
		async function placeAtDestination(dateAdded: string | null) {
			await seedShow([on(), off(false)]);
			await importPack(['S01E02']);
			const [{ relativePath }] = await filesOf(2);
			await testDb.db.delete(episodeFiles);
			await testDb.db.delete(downloadQueue);
			await writeFile(libraryPath(relativePath), 'old');
			await testDb.db.insert(episodeFiles).values({
				id: 'old-2',
				seriesId,
				seasonNumber: 1,
				episodeIds: [episodeIds[1]],
				relativePath,
				size: 3,
				dateAdded: dateAdded ?? 'unreadable'
			});
		}
		const secondAttempt = { importAttempts: 1, addedAt: '2026-02-01T00:00:00.000Z' };

		it.each(['2026-01-01T00:00:00.000Z', null])(
			'leaves it alone when it was there before the grab (added %s)',
			async (dateAdded) => {
				await placeAtDestination(dateAdded);
				const before = await fileRows();
				const { row } = await importPack(['S01E01', 'S01E02'], secondAttempt);
				expect(row.status).toBe('imported');
				await expectKept(2, before);
			}
		);

		it('replaces what the first attempt left there', async () => {
			await placeAtDestination('2026-02-02T00:00:00.000Z');
			const { result } = await importPack(['S01E01', 'S01E02'], secondAttempt);
			expect(result.importedFiles).toHaveLength(2);
			const files = await filesOf(2);
			expect(files).toHaveLength(1);
			expect(files[0].size).toBe(NEW_SIZE);
		});
	});

	describe('together with a file that is not imported for another reason', () => {
		const KEPT =
			'; 1 of 2 files not imported: their episodes are not monitored and already have a file:' +
			' Test.Show.S01E02.mkv';

		it('ends as held back when the other one is', async () => {
			await seedShow([on(), off()]);
			const before = await fileRows();
			const { row, blocked } = await importPack(['S01E01', 'S01E02'], {
				addedAt: '2025-12-01T00:00:00.000Z'
			});
			await expectKept(1, before);
			await expectKept(2, before);
			expect(row).toMatchObject({ status: 'failed', importFailed: true });
			expect(row.errorMessage).toMatch(/^Not imported: this download no longer holds the place/);
			expect(row.errorMessage).toContain(KEPT);
			expect(blocked).toHaveLength(0);
		});

		it('stays open for another attempt when the other one is broken', async () => {
			await seedShow([on(), off()]);
			const before = await fileRows();
			extractMediaInfo.mockImplementation(async (path: string) =>
				path.includes('S01E01') ? null : { videoCodec: 'hevc', width: 1920, height: 1080 }
			);
			const { row, blocked } = await importPack(['S01E01', 'S01E02']);
			await expectKept(1, before);
			await expectKept(2, before);
			expect(row).toMatchObject({
				status: 'failed',
				importFailed: false,
				errorMessage: `Failed to import any episodes${KEPT}`
			});
			expect(blocked).toHaveLength(0);
		});
	});

	describe('a pack of which every file is left alone', () => {
		it.each([
			['the episodes', [off(), off()], {}],
			['the season', [on(), on()], { seasonMonitored: false }],
			['the series', [on(), on()], { seriesMonitored: false }]
		])(
			'ends as refused, not as a failure of the release: %s switched off',
			async (_, plan, show) => {
				await seedShow(plan, show);
				const before = await fileRows();

				const { result, row, history, blocked } = await importPack(['S01E01', 'S01E02']);

				await expectKept(1, before);
				await expectKept(2, before);
				expect(result).toMatchObject({ success: false, failureReason: 'not_monitored' });
				const reason =
					'2 of 2 files not imported: their episodes are not monitored and already have a file:' +
					' Test.Show.S01E01.mkv, Test.Show.S01E02.mkv.' +
					' "Retry import" imports what is monitored by then';
				// importFailed keeps the poll from taking the row up again.
				expect(row).toMatchObject({ status: 'failed', importFailed: true, errorMessage: reason });
				expect(history).toHaveLength(1);
				expect(history[0]).toMatchObject({ status: 'failed', statusReason: reason });
				expect(blocked).toHaveLength(0);
				expect(searchBulkEpisodes).not.toHaveBeenCalled();
				const counts = await testDb.db.select().from(episodes);
				expect(counts.map((episode) => episode.consecutiveFailureCount)).toEqual([0, 0]);
				expect(await exists(join(downloadDir, 'Test.Show.S01E01.mkv'))).toBe(true);
			}
		);

		it('is imported by a retry once an episode is monitored', async () => {
			await seedShow([off(), off()]);
			const before = await fileRows();
			const { row } = await importPack(['S01E01', 'S01E02']);
			await testDb.db
				.update(episodes)
				.set({ monitored: true })
				.where(eq(episodes.id, episodeIds[0]));

			const retried = await runImport(row.id);

			expect(retried.row.status).toBe('imported');
			await expectReplaced(1);
			await expectKept(2, before);
		});

		it('is blocklisted when it lacks the monitored episode it was grabbed for', async () => {
			await testDb.db
				.insert(monitoringSettings)
				.values({ key: 'import_recovery_enabled', value: 'true' });
			// Otherwise the next search for episode 3 downloads the same pack again.
			await seedShow([off(), off(), on(false)]);
			const before = await fileRows();

			const { row, blocked } = await importPack(['S01E01', 'S01E02']);

			await expectKept(1, before);
			await expectKept(2, before);
			expect(row.status).toBe('failed');
			expect(row.errorMessage).toMatch(/^Release did not contain any of the 1 requested episodes/);
			expect(blocked).toHaveLength(1);
			expect(blocked[0]).toMatchObject({ title: PACK, reason: 'bad_release' });
			expect(searchBulkEpisodes).toHaveBeenCalledExactlyOnceWith(
				[episodeIds[2]],
				undefined,
				expect.objectContaining({ searchSource: 'automatic' })
			);
		});
	});
});
