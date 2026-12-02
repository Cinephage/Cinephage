/**
 * A completed download can name a season-0 special by title alone
 * ("… - The Blind Alchemist", "… - Whispers of Dawn"). The on-disk scan has
 * always matched those; the import path had no equivalent and failed the file
 * as "Could not parse episode info from filename", so a grabbed special never
 * reached the library (#specials).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdtemp, writeFile, rm, truncate } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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

const TV_ROOT_FOLDER_ID = 'rf-special-tv';
const DOWNLOAD_CLIENT_ID = 'dc-special';

function makeQueueItem(overrides: Partial<typeof downloadQueue.$inferInsert>) {
	return {
		id: randomUUID(),
		downloadClientId: DOWNLOAD_CLIENT_ID,
		downloadId: 'dl-special',
		title: 'Fullmetal.Alchemist.Brotherhood.OVA.BDRip.1080p',
		protocol: 'torrent',
		status: 'downloading',
		...overrides
	} as typeof downloadQueue.$inferInsert;
}

describe('ImportService numberless special by title', () => {
	let tvRootDir: string;
	let downloadDir: string;
	let service: ReturnType<typeof ImportService.getInstance>;

	beforeEach(async () => {
		clearTestDb(testDb);
		extractMediaInfo
			.mockReset()
			.mockResolvedValue({ videoCodec: 'hevc', width: 1920, height: 1080 });
		tvRootDir = await mkdtemp(join(tmpdir(), 'cinephage-special-tv-'));
		downloadDir = await mkdtemp(join(tmpdir(), 'cinephage-special-dl-'));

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

		ImportService.resetInstance();
		service = ImportService.getInstance();
	});

	afterEach(async () => {
		await rm(tvRootDir, { recursive: true, force: true });
		await rm(downloadDir, { recursive: true, force: true });
	});

	async function seedSeriesWithSpecial(title: string) {
		const seriesId = randomUUID();
		await testDb.db.insert(series).values({
			id: seriesId,
			tmdbId: 31911,
			title: 'Fullmetal Alchemist: Brotherhood',
			year: 2009,
			path: 'Fullmetal Alchemist - Brotherhood (2009)',
			rootFolderId: TV_ROOT_FOLDER_ID,
			seasonFolder: true
		});
		await testDb.db.insert(seasons).values({ seriesId, seasonNumber: 0 });
		await testDb.db.insert(seasons).values({ seriesId, seasonNumber: 1 });
		const [special] = await testDb.db
			.insert(episodes)
			.values({ seriesId, seasonNumber: 0, episodeNumber: 1, title, hasFile: false })
			.returning();
		await testDb.db
			.insert(episodes)
			.values({
				seriesId,
				seasonNumber: 1,
				episodeNumber: 1,
				title: 'Fullmetal Alchemist',
				hasFile: false
			});
		return { seriesId, special };
	}

	async function runImport(fileName: string, seriesId: string) {
		const sourcePath = join(downloadDir, fileName);
		await writeFile(sourcePath, Buffer.alloc(1, 1));
		await truncate(sourcePath, 60 * 1024 * 1024);

		const queueItem = makeQueueItem({ seriesId, outputPath: downloadDir });
		await testDb.db.insert(downloadQueue).values(queueItem);
		const [inserted] = await testDb.db
			.select()
			.from(downloadQueue)
			.where(eq(downloadQueue.id, queueItem.id!));

		const worker = new ImportWorker({
			queueItemId: inserted.id,
			mediaType: 'episode',
			title: 'Fullmetal Alchemist: Brotherhood'
		});

		return (
			service as unknown as {
				importSeries: (
					queueItem: typeof downloadQueue.$inferSelect,
					worker: InstanceType<typeof ImportWorker>,
					importOptions: Record<string, unknown>,
					canMoveFiles: boolean
				) => Promise<{ success: boolean; failedFiles: unknown[] }>;
			}
		).importSeries(inserted, worker, {}, false);
	}

	it('files a numberless file into the season-0 special whose title it names', async () => {
		const { seriesId, special } = await seedSeriesWithSpecial('The Blind Alchemist');

		const result = await runImport(
			'[NRN] Fullmetal Alchemist Brotherhood - The Blind Alchemist [BDRip 1080p 10Bit X265].mkv',
			seriesId
		);

		expect(result.failedFiles).toHaveLength(0);
		expect(result.success).toBe(true);

		const files = await testDb.db
			.select()
			.from(episodeFiles)
			.where(eq(episodeFiles.seriesId, seriesId));
		expect(files).toHaveLength(1);
		expect(files[0]!.seasonNumber).toBe(0);
		expect(files[0]!.episodeIds).toEqual([special.id]);
		expect(files[0]!.relativePath).toContain('Season 00');

		const [episode] = await testDb.db.select().from(episodes).where(eq(episodes.id, special.id));
		expect(episode!.hasFile).toBe(true);
	});

	it('still fails a numberless file whose title matches no special', async () => {
		const { seriesId } = await seedSeriesWithSpecial('The Blind Alchemist');

		const result = await runImport(
			'[NRN] Fullmetal Alchemist Brotherhood - Creditless Opening 01 [BDRip 1080p].mkv',
			seriesId
		);

		expect(result.failedFiles).toHaveLength(1);
		expect(result.success).toBe(false);
		const files = await testDb.db
			.select()
			.from(episodeFiles)
			.where(eq(episodeFiles.seriesId, seriesId));
		expect(files).toHaveLength(0);
	});
});
