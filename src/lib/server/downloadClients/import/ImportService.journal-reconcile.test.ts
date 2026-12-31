/**
 * Startup recovery of the import journal and rows that a later import has taken
 * over: the importer reuses the row of a path and renews date_added, so an
 * operation that is still open can point at a newer file than it meant.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { eq } from 'drizzle-orm';
import { createTestDb, clearTestDb, type TestDatabase } from '../../../../test/db-helper';
import {
	downloadClients,
	downloadQueue,
	episodeFiles,
	episodes,
	importOperations,
	movieFiles,
	movies,
	namingSettings,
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

vi.mock('../monitoring/DownloadMonitorService', () => ({
	downloadMonitor: { markImported: vi.fn(), markFailed: vi.fn() }
}));

const extractMediaInfo = vi.fn();
vi.mock('#lib/server/library/media-info.js', async (importOriginal) => {
	const actual = await importOriginal<typeof import('#lib/server/library/media-info.js')>();
	return {
		...actual,
		mediaInfoService: { extractMediaInfo: (...args: unknown[]) => extractMediaInfo(...args) }
	};
});

const { ImportService } = await import('./ImportService');
const { ImportWorker } = await import('#lib/server/workers/ImportWorker.js');
const { namingSettingsService } =
	await import('#lib/server/library/naming/NamingSettingsService.js');

const MOVIE_PATH = 'Test Movie (2024)';
const SHOW_PATH = 'Test Show (2024)';
const OLD = 'Test Movie (2024) [720p].mkv';
const NEW = 'Test Movie (2024) [1080p].mkv';
const OLD_EPISODE = join('Season 01', 'Test Show - S01E01 [720p].mkv');
const NEW_EPISODE = join('Season 01', 'Test Show - S01E01 [1080p].mkv');
const BEFORE_JOURNAL = '2026-01-01T10:00:00.000Z';
const JOURNALLED_AT = '2026-01-01T11:00:00.000Z';
const AFTER_JOURNAL = '2026-01-01T12:00:00.000Z';

describe('ImportService import journal recovery on start', () => {
	let rootDir: string;
	let downloadDir: string;
	let service: ReturnType<typeof ImportService.getInstance>;
	let movieId: string;
	let seriesId: string;
	let episodeId: string;

	beforeEach(async () => {
		clearTestDb(testDb);
		testDb.db.delete(importOperations).run();
		testDb.db.delete(namingSettings).run();
		namingSettingsService.invalidateCache();
		rootDir = await mkdtemp(join(tmpdir(), 'cinephage-journal-root-'));
		downloadDir = await mkdtemp(join(tmpdir(), 'cinephage-journal-dl-'));

		await testDb.db
			.insert(rootFolders)
			.values({ id: 'rf-journal', name: 'Library', path: rootDir, mediaType: 'movie' });
		movieId = randomUUID();
		await testDb.db.insert(movies).values({
			id: movieId,
			tmdbId: 1,
			title: 'Test Movie',
			year: 2024,
			path: MOVIE_PATH,
			rootFolderId: 'rf-journal',
			hasFile: true
		});
		seriesId = randomUUID();
		await testDb.db.insert(series).values({
			id: seriesId,
			tmdbId: 2,
			title: 'Test Show',
			path: SHOW_PATH,
			rootFolderId: 'rf-journal'
		});
		await testDb.db.insert(seasons).values({ seriesId, seasonNumber: 1 });
		const [episode] = await testDb.db
			.insert(episodes)
			.values({ seriesId, seasonNumber: 1, episodeNumber: 1, hasFile: true })
			.returning();
		episodeId = episode.id;

		ImportService.resetInstance();
		service = ImportService.getInstance();
	});

	afterEach(async () => {
		service.stop();
		await rm(rootDir, { recursive: true, force: true });
		await rm(downloadDir, { recursive: true, force: true });
	});

	/** A restart of the application, as far as the journal is concerned. */
	function restart() {
		service.stop();
		service.start();
	}

	function onDisk(folder: string): string[] {
		const base = join(rootDir, folder);
		return readdirSync(base, { recursive: true, withFileTypes: true })
			.filter((entry) => entry.isFile())
			.map((entry) => join(entry.parentPath, entry.name).slice(base.length + 1))
			.sort();
	}

	function writeLibraryFile(folder: string, relativePath: string, content = relativePath) {
		const fullPath = join(rootDir, folder, relativePath);
		mkdirSync(dirname(fullPath), { recursive: true });
		writeFileSync(fullPath, content);
	}

	async function addMovieFile(relativePath: string, dateAdded: string | null = BEFORE_JOURNAL) {
		const id = randomUUID();
		await testDb.db
			.insert(movieFiles)
			.values({ id, movieId, relativePath, dateAdded, quality: { resolution: '1080p' } });
		return id;
	}

	async function addEpisodeFile(relativePath: string, dateAdded: string | null = BEFORE_JOURNAL) {
		const id = randomUUID();
		await testDb.db.insert(episodeFiles).values({
			id,
			seriesId,
			seasonNumber: 1,
			episodeIds: [episodeId],
			relativePath,
			dateAdded
		});
		return id;
	}

	async function addOperation(values: Partial<typeof importOperations.$inferInsert>) {
		const id = randomUUID();
		await testDb.db.insert(importOperations).values({
			id,
			mediaType: 'movie',
			movieId,
			destinationPath: join(rootDir, MOVIE_PATH, NEW),
			status: 'registered',
			createdAt: JOURNALLED_AT,
			...values
		});
		return id;
	}

	const operation = (id: string) =>
		testDb.db.select().from(importOperations).where(eq(importOperations.id, id)).all()[0];
	const movieRows = () =>
		testDb.db
			.select()
			.from(movieFiles)
			.all()
			.map((row) => row.relativePath)
			.sort();
	const episodeRows = () =>
		testDb.db
			.select()
			.from(episodeFiles)
			.all()
			.map((row) => row.relativePath)
			.sort();

	describe.each([
		['movie', MOVIE_PATH, OLD, NEW],
		['episode', SHOW_PATH, OLD_EPISODE, NEW_EPISODE]
	] as const)('%s retirement', (mediaType, folder, oldName, newName) => {
		const addFile = (name: string, dateAdded?: string | null) =>
			mediaType === 'movie' ? addMovieFile(name, dateAdded) : addEpisodeFile(name, dateAdded);
		const rows = () => (mediaType === 'movie' ? movieRows() : episodeRows());

		async function seedOldFile(dateAdded: string | null, createdAt = JOURNALLED_AT) {
			writeLibraryFile(folder, newName);
			writeLibraryFile(folder, oldName);
			const oldFileId = await addFile(oldName, dateAdded);
			const operationId = await addOperation({
				mediaType,
				seriesId: mediaType === 'episode' ? seriesId : null,
				newFileId: await addFile(newName),
				pendingOldFileIds: [oldFileId],
				createdAt
			});
			return { oldFileId, operationId };
		}

		it('keeps a file whose row was added after the operation and closes the operation', async () => {
			const { oldFileId, operationId } = await seedOldFile(AFTER_JOURNAL);

			restart();
			restart();

			expect(onDisk(folder)).toEqual([newName, oldName].sort());
			expect(rows()).toEqual([newName, oldName].sort());
			expect(operation(operationId)).toMatchObject({
				status: 'completed',
				failedOldFileIds: null,
				error: `retirement skipped, row replaced since: ${oldFileId}`
			});
		});

		it.each([
			['an older date', BEFORE_JOURNAL, JOURNALLED_AT],
			['the same date', JOURNALLED_AT, JOURNALLED_AT],
			['no date', null, JOURNALLED_AT],
			['an unreadable date', 'unknown', JOURNALLED_AT],
			['a date, on an operation with an unreadable one', AFTER_JOURNAL, 'unknown']
		])('retires a row with %s', async (_label, dateAdded, createdAt) => {
			const { operationId } = await seedOldFile(dateAdded, createdAt);

			restart();

			expect(onDisk(folder)).toEqual([newName]);
			expect(rows()).toEqual([newName]);
			expect(operation(operationId)).toMatchObject({ status: 'completed', error: null });
		});

		it('retires the other old files of an operation that has a replaced one', async () => {
			const otherName = oldName.replace('720p', '480p');
			writeLibraryFile(folder, newName);
			writeLibraryFile(folder, oldName);
			writeLibraryFile(folder, otherName);
			const replacedId = await addFile(oldName, AFTER_JOURNAL);
			const operationId = await addOperation({
				mediaType,
				seriesId: mediaType === 'episode' ? seriesId : null,
				newFileId: await addFile(newName),
				pendingOldFileIds: [replacedId, await addFile(otherName)]
			});

			restart();

			expect(onDisk(folder)).toEqual([newName, oldName].sort());
			expect(rows()).toEqual([newName, oldName].sort());
			expect(operation(operationId).status).toBe('completed');
		});

		it('drops the row of an old file that is already gone from disk', async () => {
			const { operationId } = await seedOldFile(BEFORE_JOURNAL);
			await rm(join(rootDir, folder, oldName));

			restart();

			expect(onDisk(folder)).toEqual([newName]);
			expect(rows()).toEqual([newName]);
			expect(operation(operationId)).toMatchObject({ status: 'completed', error: null });
		});

		it('keeps the row and flags the operation when the old file cannot be removed', async () => {
			const { oldFileId, operationId } = await seedOldFile(BEFORE_JOURNAL);
			// A directory under the old name makes unlink fail, also for root.
			await rm(join(rootDir, folder, oldName));
			writeLibraryFile(folder, `${oldName}/keep.txt`);
			const before = onDisk(folder);

			restart();

			expect(onDisk(folder)).toEqual(before);
			expect(rows()).toEqual([newName, oldName].sort());
			expect(operation(operationId)).toMatchObject({
				status: 'recovery_required',
				failedOldFileIds: [oldFileId]
			});
		});
	});

	it('leaves a later file that took over the name of an old, still open operation alone', async () => {
		// Two wanted resolutions and a file name format without the resolution:
		// a later 2160p import gets exactly the name the retired file had.
		await namingSettingsService.updateConfig({ movieFileFormat: '{Title} ({Year})' });
		testDb.db
			.update(movies)
			.set({ desiredQualities: ['1080p', '2160p'] })
			.where(eq(movies.id, movieId))
			.run();
		const retiredName = 'Test Movie (2024).mkv';
		const replacementName = 'Test Movie (2024).mp4';
		writeLibraryFile(MOVIE_PATH, retiredName, 'retired');
		writeLibraryFile(MOVIE_PATH, replacementName, 'replacement');
		const retiredId = await addMovieFile(retiredName);
		const operationId = await addOperation({
			newFileId: await addMovieFile(replacementName),
			pendingOldFileIds: [retiredId]
		});

		// The state an earlier version left behind: it removed the old file but
		// kept its row and never closed the operation.
		await rm(join(rootDir, MOVIE_PATH, retiredName));
		expect(onDisk(MOVIE_PATH)).toEqual([replacementName]);

		const sourcePath = join(downloadDir, 'Test.Movie.2024.2160p.WEB-DL-GROUP.mkv');
		await writeFile(sourcePath, '');
		await truncate(sourcePath, 60 * 1024 * 1024);
		extractMediaInfo.mockResolvedValue({ videoCodec: 'hevc', width: 3840, height: 2160 });
		await testDb.db.insert(downloadClients).values({
			id: 'dc-journal',
			name: 'qbit',
			implementation: 'qbittorrent',
			host: 'localhost',
			port: 8080
		});
		const [queueItem] = await testDb.db
			.insert(downloadQueue)
			.values({
				downloadClientId: 'dc-journal',
				downloadId: 'dl-journal',
				title: 'Test.Movie.2024.2160p.WEB-DL-GROUP',
				protocol: 'torrent',
				status: 'downloading',
				movieId,
				outputPath: downloadDir
			} as typeof downloadQueue.$inferInsert)
			.returning();
		const result = await (
			service as unknown as {
				importMovie: (
					item: typeof downloadQueue.$inferSelect,
					worker: InstanceType<typeof ImportWorker>,
					importOptions: Record<string, unknown>,
					canMoveFiles: boolean
				) => Promise<{ success: boolean }>;
			}
		).importMovie(
			queueItem,
			new ImportWorker({ queueItemId: queueItem.id, mediaType: 'movie', title: 'Test Movie' }),
			{},
			false
		);
		expect(result.success).toBe(true);
		expect(onDisk(MOVIE_PATH)).toEqual([retiredName, replacementName]);
		const newSize = readFileSync(join(rootDir, MOVIE_PATH, retiredName)).length;

		restart();

		expect(onDisk(MOVIE_PATH)).toEqual([retiredName, replacementName]);
		expect(readFileSync(join(rootDir, MOVIE_PATH, retiredName)).length).toBe(newSize);
		expect(movieRows()).toEqual([retiredName, replacementName]);
		expect(existsSync(sourcePath)).toBe(true);
		expect(operation(operationId).status).toBe('completed');
	});
});
