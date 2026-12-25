/**
 * A season pack can hold files that never import: episodes the library counts
 * differently (26 on disk, 24 in the metadata), creditless openings, a damaged
 * file. One of them used to keep every old file of the season next to the new
 * ones, so each episode was in the library twice.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { access, mkdir, mkdtemp, rm, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { eq } from 'drizzle-orm';
import { createTestDb, clearTestDb, type TestDatabase } from '../../../../test/db-helper';
import {
	downloadClients,
	downloadQueue,
	episodes,
	episodeFiles,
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
	downloadMonitor: {
		markImported: vi.fn(),
		markFailed: vi.fn()
	}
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

const TV_ROOT_FOLDER_ID = 'rf-partial-pack';
const DOWNLOAD_CLIENT_ID = 'dc-partial-pack';
const SERIES_PATH = 'Justice League';
const FILE_SIZE = 60 * 1024 * 1024;

async function exists(path: string): Promise<boolean> {
	return access(path).then(
		() => true,
		() => false
	);
}

describe('ImportService replaces old files when part of a pack fails', () => {
	let tvRootDir: string;
	let downloadDir: string;
	let seriesId: string;
	let episodeIds: string[];
	let service: ReturnType<typeof ImportService.getInstance>;

	beforeEach(async () => {
		clearTestDb(testDb);
		extractMediaInfo
			.mockReset()
			.mockResolvedValue({ videoCodec: 'av1', width: 1440, height: 1080 });
		tvRootDir = await mkdtemp(join(tmpdir(), 'cinephage-partial-tv-'));
		downloadDir = await mkdtemp(join(tmpdir(), 'cinephage-partial-dl-'));

		await testDb.db.insert(rootFolders).values({
			id: TV_ROOT_FOLDER_ID,
			name: 'TV',
			path: tvRootDir,
			mediaType: 'tv'
		});
		await testDb.db.insert(downloadClients).values({
			id: DOWNLOAD_CLIENT_ID,
			name: 'qbit',
			implementation: 'qbittorrent',
			enabled: true,
			host: 'localhost',
			port: 8080,
			useSsl: false
		});

		// The metadata knows three episodes.
		seriesId = randomUUID();
		await testDb.db.insert(series).values({
			id: seriesId,
			tmdbId: 1618,
			title: 'Justice League',
			year: 2001,
			path: SERIES_PATH,
			rootFolderId: TV_ROOT_FOLDER_ID,
			seasonFolder: true
		});
		await testDb.db.insert(seasons).values({ seriesId, seasonNumber: 1 });
		episodeIds = [];
		for (let episodeNumber = 1; episodeNumber <= 3; episodeNumber++) {
			const [episode] = await testDb.db
				.insert(episodes)
				.values({
					seriesId,
					seasonNumber: 1,
					episodeNumber,
					title: `Episode ${episodeNumber}`,
					hasFile: true
				})
				.returning();
			episodeIds.push(episode!.id);
		}

		ImportService.resetInstance();
		service = ImportService.getInstance();
	});

	afterEach(async () => {
		await rm(tvRootDir, { recursive: true, force: true });
		await rm(downloadDir, { recursive: true, force: true });
	});

	async function createVideo(path: string) {
		await mkdir(dirname(path), { recursive: true });
		await writeFile(path, Buffer.alloc(1, 1));
		await truncate(path, FILE_SIZE);
	}

	/** A file the library holds already, from before the pack. */
	async function addOldFile(relativePath: string, ...episodeNumbers: number[]) {
		await createVideo(join(tvRootDir, SERIES_PATH, relativePath));
		const id = randomUUID();
		await testDb.db.insert(episodeFiles).values({
			id,
			seriesId,
			seasonNumber: 1,
			episodeIds: episodeNumbers.map((episodeNumber) => episodeIds[episodeNumber - 1]!),
			relativePath,
			size: FILE_SIZE
		});
		return { id, path: join(tvRootDir, SERIES_PATH, relativePath) };
	}

	async function importPack(...fileNames: string[]) {
		for (const fileName of fileNames) await createVideo(join(downloadDir, fileName));

		const queueId = randomUUID();
		await testDb.db.insert(downloadQueue).values({
			id: queueId,
			downloadClientId: DOWNLOAD_CLIENT_ID,
			downloadId: 'dl-partial-pack',
			title: 'Justice.League.S01.MULTi.1080p.NF.WEB.DDP.AV1-BTT',
			protocol: 'torrent',
			status: 'downloading',
			infoHash: 'partial-pack-hash',
			seriesId,
			seasonNumber: 1,
			outputPath: downloadDir
		});
		const [queueItem] = await testDb.db
			.select()
			.from(downloadQueue)
			.where(eq(downloadQueue.id, queueId));

		const worker = new ImportWorker({
			queueItemId: queueId,
			mediaType: 'episode',
			title: 'Justice League'
		});
		return (
			service as unknown as {
				importSeries: (
					queueItem: typeof downloadQueue.$inferSelect,
					worker: InstanceType<typeof ImportWorker>,
					importOptions: Record<string, unknown>,
					canMoveFiles: boolean
				) => Promise<{ success: boolean; importedFiles: unknown[]; failedFiles: unknown[] }>;
			}
		).importSeries(queueItem!, worker, {}, false);
	}

	async function filesOfEpisode(episodeNumber: number) {
		const files = await testDb.db
			.select()
			.from(episodeFiles)
			.where(eq(episodeFiles.seriesId, seriesId));
		return files.filter((file) => file.episodeIds?.includes(episodeIds[episodeNumber - 1]!));
	}

	it('replaces the old files when the pack has an episode the metadata does not know', async () => {
		const old = [
			await addOldFile('Justice League - S01E01 - Old Bluray-1080p.mkv', 1),
			await addOldFile('Justice League - S01E02 - Old Bluray-1080p.mkv', 2)
		];

		const result = await importPack(
			'Justice.League.S01E01.1080p.WEB.AV1-BTT.mkv',
			'Justice.League.S01E02.1080p.WEB.AV1-BTT.mkv',
			'Justice.League.S01E03.1080p.WEB.AV1-BTT.mkv',
			'Justice.League.S01E04.1080p.WEB.AV1-BTT.mkv'
		);

		expect(result.importedFiles).toHaveLength(3);
		expect(result.failedFiles).toHaveLength(1);
		for (const file of old) expect(await exists(file.path)).toBe(false);
		for (const episodeNumber of [1, 2, 3]) {
			const files = await filesOfEpisode(episodeNumber);
			expect(files).toHaveLength(1);
			expect(files[0]!.infoHash).toBe('partial-pack-hash');
			expect(await exists(join(tvRootDir, SERIES_PATH, files[0]!.relativePath))).toBe(true);
		}
	});

	it('keeps the old file of an episode whose new file failed', async () => {
		const first = await addOldFile('Justice League - S01E01 - Old Bluray-1080p.mkv', 1);
		const second = await addOldFile('Justice League - S01E02 - Old Bluray-1080p.mkv', 2);
		extractMediaInfo.mockImplementation(async (path: string) =>
			basename(path).includes('S01E02') ? null : { videoCodec: 'av1', width: 1440, height: 1080 }
		);

		const result = await importPack(
			'Justice.League.S01E01.1080p.WEB.AV1-BTT.mkv',
			'Justice.League.S01E02.1080p.WEB.AV1-BTT.mkv'
		);

		expect(result.failedFiles).toHaveLength(1);
		expect(await exists(first.path)).toBe(false);
		expect(await exists(second.path)).toBe(true);
		expect((await filesOfEpisode(2)).map((file) => file.id)).toEqual([second.id]);
	});

	it('keeps an old file of two episodes when only one of them was imported', async () => {
		const both = await addOldFile('Justice League - S01E02-E03 - Old Bluray-1080p.mkv', 2, 3);
		extractMediaInfo.mockImplementation(async (path: string) =>
			basename(path).includes('S01E03') ? null : { videoCodec: 'av1', width: 1440, height: 1080 }
		);

		const result = await importPack(
			'Justice.League.S01E01.1080p.WEB.AV1-BTT.mkv',
			'Justice.League.S01E02.1080p.WEB.AV1-BTT.mkv',
			'Justice.League.S01E03.1080p.WEB.AV1-BTT.mkv'
		);

		expect(result.failedFiles).toHaveLength(1);
		expect(await exists(both.path)).toBe(true);
		expect((await filesOfEpisode(3)).map((file) => file.id)).toEqual([both.id]);
	});
});
