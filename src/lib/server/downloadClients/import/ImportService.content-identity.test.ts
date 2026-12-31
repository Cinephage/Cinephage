/**
 * End-to-end coverage for the content-identity guard (#598) inside
 * ImportService.importMovie: proves the real transfer is actually skipped
 * on disk (not just that the pure decision function returns true), and that
 * a genuinely new file still transfers normally.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, writeFile, rm, access, stat, truncate, rename } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { eq } from 'drizzle-orm';
import { createTestDb, clearTestDb, type TestDatabase } from '../../../../test/db-helper';
import {
	blocklist,
	downloadClients,
	downloadHistory,
	downloadQueue,
	movies,
	movieFiles,
	rootFolders,
	series,
	seasons,
	episodes,
	episodeFiles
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

const markImported = vi.fn();
const markFailed = vi.fn();
vi.mock('../monitoring/DownloadMonitorService', () => ({
	downloadMonitor: {
		markImported: (...args: unknown[]) => markImported(...args),
		markFailed: (...args: unknown[]) => markFailed(...args)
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

const runFFprobe = vi.fn();
vi.mock('#lib/server/library/ffprobe.js', async (importOriginal) => {
	const actual = await importOriginal<typeof import('#lib/server/library/ffprobe.js')>();
	return { ...actual, runFFprobe: (...args: unknown[]) => runFFprobe(...args) };
});

const { ImportService } = await import('./ImportService');
const { ImportWorker } = await import('#lib/server/workers/ImportWorker.js');
// The real probe parser, for tests that need media info exactly as a probe
// builds it. The mocked service above returns whatever a test hands it.
const { mediaInfoService: realMediaInfoService } = await vi.importActual<
	typeof import('#lib/server/library/media-info.js')
>('#lib/server/library/media-info.js');

const ROOT_FOLDER_ID = 'rf-ci';
const TV_ROOT_FOLDER_ID = 'rf-ci-tv';
const DOWNLOAD_CLIENT_ID = 'dc-ci';

async function seedBaseFixtures(rootPath: string, tvRootPath?: string) {
	await testDb.db.insert(rootFolders).values({
		id: ROOT_FOLDER_ID,
		name: 'Movies',
		path: rootPath,
		mediaType: 'movie'
	});
	if (tvRootPath) {
		await testDb.db.insert(rootFolders).values({
			id: TV_ROOT_FOLDER_ID,
			name: 'TV',
			path: tvRootPath,
			mediaType: 'tv'
		});
	}
	await testDb.db.insert(downloadClients).values({
		id: DOWNLOAD_CLIENT_ID,
		name: 'qbit',
		implementation: 'qbittorrent',
		enabled: true,
		host: 'localhost',
		port: 8080,
		useSsl: false
	});
}

function makeQueueItem(overrides: Partial<typeof downloadQueue.$inferInsert>) {
	return {
		id: randomUUID(),
		downloadClientId: DOWNLOAD_CLIENT_ID,
		downloadId: 'dl-1',
		title: 'Test.Movie.2026.1080p.WEB-DL-GROUP',
		protocol: 'torrent',
		status: 'downloading',
		...overrides
	} as typeof downloadQueue.$inferInsert;
}

describe('ImportService content-identity guard end-to-end (#598)', () => {
	let rootDir: string;
	let tvRootDir: string;
	let downloadDir: string;
	let service: ReturnType<typeof ImportService.getInstance>;

	beforeEach(async () => {
		clearTestDb(testDb);
		markImported.mockReset();
		markFailed.mockReset();
		extractMediaInfo
			.mockReset()
			.mockResolvedValue({ videoCodec: 'hevc', width: 1920, height: 1080 });
		rootDir = await mkdtemp(join(tmpdir(), 'cinephage-ci-root-'));
		tvRootDir = await mkdtemp(join(tmpdir(), 'cinephage-ci-tv-root-'));
		downloadDir = await mkdtemp(join(tmpdir(), 'cinephage-ci-dl-'));
		await seedBaseFixtures(rootDir, tvRootDir);
		ImportService.resetInstance();
		service = ImportService.getInstance();
	});

	afterEach(async () => {
		await rm(rootDir, { recursive: true, force: true });
		await rm(tvRootDir, { recursive: true, force: true });
		await rm(downloadDir, { recursive: true, force: true });
	});

	it('skips the real file transfer when an infoHash-identical file already exists', async () => {
		const movieId = randomUUID();
		await testDb.db.insert(movies).values({
			id: movieId,
			tmdbId: 42,
			title: 'Test Movie',
			year: 2026,
			path: 'Test Movie (2026)',
			rootFolderId: ROOT_FOLDER_ID,
			hasFile: true
		});
		const existingRelativePath = 'Test Movie (2026) [Bluray-1080p].mkv';
		await testDb.db.insert(movieFiles).values({
			id: randomUUID(),
			movieId,
			relativePath: existingRelativePath,
			size: 123,
			infoHash: 'shared-hash-abc'
		});
		// The row's file, as recorded: the guard only skips for a file that is
		// really there.
		await mkdir(join(rootDir, 'Test Movie (2026)'), { recursive: true });
		await writeFile(join(rootDir, 'Test Movie (2026)', existingRelativePath), Buffer.alloc(123, 1));

		const sourcePath = join(downloadDir, 'Test.Movie.2026.1080p.WEB-DL-GROUP.mkv');
		await writeFile(sourcePath, Buffer.alloc(1, 1));
		await truncate(sourcePath, 60 * 1024 * 1024);

		const queueItem = makeQueueItem({
			movieId,
			infoHash: 'shared-hash-abc',
			outputPath: downloadDir
		});
		await testDb.db.insert(downloadQueue).values(queueItem);
		const [insertedQueueItem] = await testDb.db
			.select()
			.from(downloadQueue)
			.where(eq(downloadQueue.id, queueItem.id!));

		const worker = new ImportWorker({
			queueItemId: queueItem.id!,
			mediaType: 'movie',
			title: 'Test Movie'
		});

		const result = await (
			service as unknown as {
				importMovie: (
					queueItem: typeof downloadQueue.$inferSelect,
					worker: InstanceType<typeof ImportWorker>,
					importOptions: Record<string, unknown>,
					canMoveFiles: boolean
				) => Promise<{
					success: boolean;
					importedFiles: Array<{ transferMode: string }>;
				}>;
			}
		).importMovie(insertedQueueItem, worker, {}, false);

		expect(result.success).toBe(true);
		expect(result.importedFiles[0]?.transferMode).toBe('skip-duplicate');

		// The real proof: the source file was never touched/moved/deleted,
		// and no duplicate row or file was written.
		await expect(access(sourcePath)).resolves.toBeUndefined();
		const files = await testDb.db.select().from(movieFiles).where(eq(movieFiles.movieId, movieId));
		expect(files).toHaveLength(1);
		expect(files[0].relativePath).toBe(existingRelativePath);
	});

	it('transfers normally when the content is genuinely new (no false positive)', async () => {
		const movieId = randomUUID();
		await testDb.db.insert(movies).values({
			id: movieId,
			tmdbId: 43,
			title: 'Other Movie',
			year: 2025,
			path: 'Other Movie (2025)',
			rootFolderId: ROOT_FOLDER_ID,
			hasFile: false
		});

		const sourcePath = join(downloadDir, 'Other.Movie.2025.1080p.WEB-DL-GROUP.mkv');
		await writeFile(sourcePath, Buffer.alloc(1, 2));
		await truncate(sourcePath, 70 * 1024 * 1024);

		const queueItem = makeQueueItem({
			title: 'Other.Movie.2025.1080p.WEB-DL-GROUP',
			movieId,
			infoHash: 'unique-hash-xyz',
			outputPath: downloadDir
		});
		await testDb.db.insert(downloadQueue).values(queueItem);
		const [insertedQueueItem] = await testDb.db
			.select()
			.from(downloadQueue)
			.where(eq(downloadQueue.id, queueItem.id!));

		const worker = new ImportWorker({
			queueItemId: queueItem.id!,
			mediaType: 'movie',
			title: 'Other Movie'
		});

		const result = await (
			service as unknown as {
				importMovie: (
					queueItem: typeof downloadQueue.$inferSelect,
					worker: InstanceType<typeof ImportWorker>,
					importOptions: Record<string, unknown>,
					canMoveFiles: boolean
				) => Promise<{
					success: boolean;
					importedFiles: Array<{ transferMode: string; destPath: string }>;
				}>;
			}
		).importMovie(insertedQueueItem, worker, {}, false);

		expect(result.success).toBe(true);
		expect(result.importedFiles[0]?.transferMode).not.toBe('skip-duplicate');
		await expect(access(result.importedFiles[0]!.destPath)).resolves.toBeUndefined();
		const files = await testDb.db.select().from(movieFiles).where(eq(movieFiles.movieId, movieId));
		expect(files).toHaveLength(1);
	});

	it('resets the consecutive failure count on a successful import (FailureCapSpecification)', async () => {
		const movieId = randomUUID();
		await testDb.db.insert(movies).values({
			id: movieId,
			tmdbId: 44,
			title: 'Previously Failing Movie',
			year: 2025,
			path: 'Previously Failing Movie (2025)',
			rootFolderId: ROOT_FOLDER_ID,
			hasFile: false,
			// Simulates several prior failed grab attempts against other releases,
			// below the failure cap but non-zero - a successful import should
			// clear this back to 0 so the item isn't left partway to the cap.
			consecutiveFailureCount: 4
		});

		const sourcePath = join(downloadDir, 'Previously.Failing.Movie.2025.1080p.WEB-DL-GROUP.mkv');
		await writeFile(sourcePath, Buffer.alloc(1, 2));
		await truncate(sourcePath, 70 * 1024 * 1024);

		const queueItem = makeQueueItem({
			title: 'Previously.Failing.Movie.2025.1080p.WEB-DL-GROUP',
			movieId,
			infoHash: 'unique-hash-reset',
			outputPath: downloadDir
		});
		await testDb.db.insert(downloadQueue).values(queueItem);
		const [insertedQueueItem] = await testDb.db
			.select()
			.from(downloadQueue)
			.where(eq(downloadQueue.id, queueItem.id!));

		const worker = new ImportWorker({
			queueItemId: queueItem.id!,
			mediaType: 'movie',
			title: 'Previously Failing Movie'
		});

		const result = await (
			service as unknown as {
				importMovie: (
					queueItem: typeof downloadQueue.$inferSelect,
					worker: InstanceType<typeof ImportWorker>,
					importOptions: Record<string, unknown>,
					canMoveFiles: boolean
				) => Promise<{ success: boolean }>;
			}
		).importMovie(insertedQueueItem, worker, {}, false);

		expect(result.success).toBe(true);
		const [movie] = await testDb.db.select().from(movies).where(eq(movies.id, movieId));
		expect(movie.hasFile).toBe(true);
		expect(movie.consecutiveFailureCount).toBe(0);
	});

	it('does not clobber another episode in the same batch just because the release infoHash matches (issue #637)', async () => {
		const seriesId = randomUUID();
		await testDb.db.insert(series).values({
			id: seriesId,
			tmdbId: 9001,
			title: 'Solo Leveling',
			year: 2024,
			path: 'Solo Leveling (2024)',
			rootFolderId: TV_ROOT_FOLDER_ID,
			seasonFolder: true
		});
		await testDb.db.insert(seasons).values({ seriesId, seasonNumber: 1 });
		const [ep1] = await testDb.db
			.insert(episodes)
			.values({ seriesId, seasonNumber: 1, episodeNumber: 1, hasFile: false })
			.returning();
		const [ep2] = await testDb.db
			.insert(episodes)
			.values({ seriesId, seasonNumber: 1, episodeNumber: 2, hasFile: false })
			.returning();

		// A season-pack-style grab title with no episode number - every file in
		// the batch shares this queueItem (and therefore the same infoHash).
		const queueItem = makeQueueItem({
			title: 'Solo.Leveling.2024.S01.1080p.WEB-DL-GROUP',
			seriesId,
			seasonNumber: 1,
			infoHash: 'season-pack-hash',
			outputPath: downloadDir
		});
		await testDb.db.insert(downloadQueue).values(queueItem);
		const [insertedQueueItem] = await testDb.db
			.select()
			.from(downloadQueue)
			.where(eq(downloadQueue.id, queueItem.id!));

		const worker = new ImportWorker({
			queueItemId: queueItem.id!,
			mediaType: 'episode',
			title: 'Solo Leveling'
		});

		const serviceWithPrivate = service as unknown as {
			importEpisodeFile: (
				videoFile: { path: string; size: number },
				seriesData: typeof series.$inferSelect,
				rootFolder: typeof rootFolders.$inferSelect,
				queueItem: typeof downloadQueue.$inferSelect,
				canMoveFiles: boolean,
				worker: InstanceType<typeof ImportWorker>,
				importOptions: Record<string, unknown>,
				deferRetirement: boolean
			) => Promise<{ success: boolean; sourcePath: string; error?: string }>;
		};

		const [seriesRow] = await testDb.db.select().from(series).where(eq(series.id, seriesId));
		const [tvRootFolder] = await testDb.db
			.select()
			.from(rootFolders)
			.where(eq(rootFolders.id, TV_ROOT_FOLDER_ID));

		// Each file carries its own correct SxxEyy, exactly like the real
		// per-episode .strm files in a usenet season pack - but they all share
		// one queue item/infoHash since they came from a single grab.
		for (const [name, size] of [
			['Solo.Leveling.S01E01.1080p.WEB-DL-GROUP.mkv', 60],
			['Solo.Leveling.S01E02.1080p.WEB-DL-GROUP.mkv', 70]
		] as const) {
			const path = join(downloadDir, name);
			await writeFile(path, Buffer.alloc(1, 1));
			await truncate(path, size * 1024 * 1024);
			const result = await serviceWithPrivate.importEpisodeFile(
				{ path, size: size * 1024 * 1024 },
				seriesRow,
				tvRootFolder,
				insertedQueueItem,
				false,
				worker,
				{},
				true
			);
			expect(result.success).toBe(true);
		}

		const files = await testDb.db
			.select()
			.from(episodeFiles)
			.where(eq(episodeFiles.seriesId, seriesId));
		expect(files).toHaveLength(2);

		const byEpisode = (id: string) => files.find((f) => f.episodeIds?.includes(id));
		expect(byEpisode(ep1.id)?.relativePath).not.toBe(byEpisode(ep2.id)?.relativePath);
	});

	it('imports a full 13-episode usenet season pack of uniform tiny .strm placeholders without cross-linking episodes, including on a repeat pass (issue #637)', async () => {
		// Every .strm placeholder is the same tiny size with identical probed
		// mediaInfo (STRM placeholders get synthetic info) - this is the
		// worst case: contentAlreadyPresent's size+mediaInfo fallback branch
		// would ALSO call every pair of files "identical" if not for the
		// episodeIds-overlap guard.
		extractMediaInfo.mockResolvedValue({ format: 'strm' });

		const seriesId = randomUUID();
		await testDb.db.insert(series).values({
			id: seriesId,
			tmdbId: 9002,
			title: 'Solo Leveling',
			year: 2024,
			path: 'Solo Leveling (2024)',
			rootFolderId: TV_ROOT_FOLDER_ID,
			seasonFolder: true
		});
		await testDb.db.insert(seasons).values({ seriesId, seasonNumber: 1 });
		const episodeTitles = [
			"I'm Used to It",
			'If I Had One More Chance',
			"It's Like a Game",
			"I've Gotta Get Stronger",
			'A Pretty Good Deal',
			'The Real Hunt Begins',
			"Let's See How Far I Can Go",
			'How to Get Stronger',
			'This Is Frustrating',
			"You've Been Hiding Your Skills",
			'What Is This, a Picnic?',
			'A Knight Who Defends an Empty Throne',
			'Arise'
		];
		const insertedEpisodes = [];
		for (let i = 0; i < episodeTitles.length; i++) {
			const [ep] = await testDb.db
				.insert(episodes)
				.values({
					seriesId,
					seasonNumber: 1,
					episodeNumber: i + 1,
					title: episodeTitles[i],
					hasFile: false
				})
				.returning();
			insertedEpisodes.push(ep);
		}

		const queueItem = makeQueueItem({
			title: 'Solo.Leveling.2024.S01.1080p.CR.WEB-DL.MULTI.AAC2.0.H.264-OldT',
			seriesId,
			seasonNumber: 1,
			infoHash: 'season-pack-hash-full',
			outputPath: downloadDir
		});
		await testDb.db.insert(downloadQueue).values(queueItem);

		for (let i = 1; i <= episodeTitles.length; i++) {
			const ep = String(i).padStart(2, '0');
			const path = join(
				downloadDir,
				`Solo.Leveling.S01E${ep}.1080p.CR.WEB-DL.MULTI.AAC2.0.H.264-OldT.mkv.strm`
			);
			await writeFile(path, 'https://example.com/stream');
		}

		const serviceWithImportSeries = service as unknown as {
			importSeries: (
				queueItem: typeof downloadQueue.$inferSelect,
				worker: InstanceType<typeof ImportWorker>,
				importOptions: Record<string, unknown>,
				canMoveFiles: boolean
			) => Promise<{ success: boolean; importedFiles: unknown[]; failedFiles: unknown[] }>;
		};

		async function runImportPass() {
			const [insertedQueueItem] = await testDb.db
				.select()
				.from(downloadQueue)
				.where(eq(downloadQueue.id, queueItem.id!));
			const worker = new ImportWorker({
				queueItemId: queueItem.id!,
				mediaType: 'episode',
				title: 'Solo Leveling'
			});
			return serviceWithImportSeries.importSeries(
				insertedQueueItem,
				worker,
				{ allowStrmSmall: true },
				false
			);
		}

		const firstPass = await runImportPass();
		expect(firstPass.failedFiles).toHaveLength(0);

		// A 13-file batch must report the series folder, not an arbitrary one
		// of its files (which read as "imported to episode 1").
		expect(markImported).toHaveBeenCalledWith(
			queueItem.id,
			join(tvRootDir, 'Solo Leveling (2024)'),
			'torrent'
		);

		let files = await testDb.db
			.select()
			.from(episodeFiles)
			.where(eq(episodeFiles.seriesId, seriesId));
		expect(files).toHaveLength(13);
		for (const ep of insertedEpisodes) {
			const owners = files.filter((f) => f.episodeIds?.includes(ep.id));
			expect(owners).toHaveLength(1);
			expect(owners[0].relativePath).toContain(`S01E${String(ep.episodeNumber).padStart(2, '0')}`);
		}

		// Re-run the exact same pass again (mirrors a repeat monitor cycle
		// reprocessing the same completed download) - nothing should move.
		const secondPass = await runImportPass();
		expect(secondPass.failedFiles).toHaveLength(0);

		files = await testDb.db.select().from(episodeFiles).where(eq(episodeFiles.seriesId, seriesId));
		expect(files).toHaveLength(13);
		for (const ep of insertedEpisodes) {
			const owners = files.filter((f) => f.episodeIds?.includes(ep.id));
			expect(owners).toHaveLength(1);
			expect(owners[0].relativePath).toContain(`S01E${String(ep.episodeNumber).padStart(2, '0')}`);
		}
	});

	it('reports the specific file as the imported path for a single-episode grab', async () => {
		const seriesId = randomUUID();
		await testDb.db.insert(series).values({
			id: seriesId,
			tmdbId: 9003,
			title: 'Solo Leveling',
			year: 2024,
			path: 'Solo Leveling (2024)',
			rootFolderId: TV_ROOT_FOLDER_ID,
			seasonFolder: true
		});
		await testDb.db.insert(seasons).values({ seriesId, seasonNumber: 1 });
		await testDb.db.insert(episodes).values({
			seriesId,
			seasonNumber: 1,
			episodeNumber: 1,
			title: "I'm Used to It",
			hasFile: false
		});

		const queueItem = makeQueueItem({
			title: 'Solo.Leveling.S01E01.1080p.CR.WEB-DL.AAC2.0.H.264-OldT',
			seriesId,
			seasonNumber: 1,
			infoHash: 'single-episode-hash',
			outputPath: downloadDir
		});
		await testDb.db.insert(downloadQueue).values(queueItem);
		const [insertedQueueItem] = await testDb.db
			.select()
			.from(downloadQueue)
			.where(eq(downloadQueue.id, queueItem.id!));

		const path = join(
			downloadDir,
			'Solo.Leveling.S01E01.1080p.CR.WEB-DL.AAC2.0.H.264-OldT.mkv.strm'
		);
		await writeFile(path, 'https://example.com/stream');

		const worker = new ImportWorker({
			queueItemId: queueItem.id!,
			mediaType: 'episode',
			title: 'Solo Leveling'
		});

		await (
			service as unknown as {
				importSeries: (
					queueItem: typeof downloadQueue.$inferSelect,
					worker: InstanceType<typeof ImportWorker>,
					importOptions: Record<string, unknown>,
					canMoveFiles: boolean
				) => Promise<{ success: boolean }>;
			}
		).importSeries(insertedQueueItem, worker, { allowStrmSmall: true }, false);

		const call = markImported.mock.calls.find((args) => args[0] === queueItem.id);
		expect(call?.[1]).toContain(join(tvRootDir, 'Solo Leveling (2024)', 'Season 01'));
		expect(call?.[1]).toContain('S01E01');
		expect(call?.[2]).toBe('torrent');
	});

	it('does not skip a re-grab of a .strm episode from a different release, even with identical size/mediaInfo', async () => {
		// Every .strm candidate gets this exact synthetic mediaInfo whenever
		// probing degrades (mount not ready, timeout, etc.) - a genuinely
		// different release must still import, not be mistaken for a dup.
		extractMediaInfo.mockResolvedValue({
			containerFormat: 'strm',
			videoCodec: 'HLS',
			width: 1920,
			height: 1080
		});

		const seriesId = randomUUID();
		await testDb.db.insert(series).values({
			id: seriesId,
			tmdbId: 9004,
			title: 'Solo Leveling',
			year: 2024,
			path: 'Solo Leveling (2024)',
			rootFolderId: TV_ROOT_FOLDER_ID,
			seasonFolder: true
		});
		await testDb.db.insert(seasons).values({ seriesId, seasonNumber: 1 });
		const [ep1] = await testDb.db
			.insert(episodes)
			.values({
				seriesId,
				seasonNumber: 1,
				episodeNumber: 1,
				title: "I'm Used to It",
				hasFile: true
			})
			.returning();

		// Simulate the first import already on disk, from a different
		// release (OldT group), with the uniform synthetic strm mediaInfo.
		await testDb.db.insert(episodeFiles).values({
			id: randomUUID(),
			seriesId,
			seasonNumber: 1,
			episodeIds: [ep1.id],
			relativePath:
				"Season 01/Solo Leveling (2024) - S01E01 - I'm Used to It [WEB-DL-1080p]-OldT.strm",
			size: 170,
			infoHash: 'old-release-hash',
			mediaInfo: { containerFormat: 'strm', videoCodec: 'HLS', width: 1920, height: 1080 }
		});

		// A brand new, different release (ADWeb group, different infoHash).
		const queueItem = makeQueueItem({
			title: 'Solo.Leveling.S01.2024.1080p.AMZN.WEB-DL.H.264.DDP2.0-ADWeb',
			seriesId,
			seasonNumber: 1,
			infoHash: 'new-release-hash-adweb',
			outputPath: downloadDir
		});
		await testDb.db.insert(downloadQueue).values(queueItem);
		const [insertedQueueItem] = await testDb.db
			.select()
			.from(downloadQueue)
			.where(eq(downloadQueue.id, queueItem.id!));

		const path = join(
			downloadDir,
			'Solo.Leveling.S01E01.1080p.AMZN.WEB-DL.H.264.DDP2.0-ADWeb.mkv.strm'
		);
		// Deliberately padded to the exact same size as the existing row
		// (170 bytes) - proves this isn't skipped via the content-identity
		// guard even when size AND mediaInfo coincidentally match too.
		await writeFile(path, 'https://example.com/stream-but-different');
		await truncate(path, 170);

		const worker = new ImportWorker({
			queueItemId: queueItem.id!,
			mediaType: 'episode',
			title: 'Solo Leveling'
		});

		const result = await (
			service as unknown as {
				importSeries: (
					queueItem: typeof downloadQueue.$inferSelect,
					worker: InstanceType<typeof ImportWorker>,
					importOptions: Record<string, unknown>,
					canMoveFiles: boolean
				) => Promise<{
					success: boolean;
					importedFiles: Array<{ transferMode: string }>;
				}>;
			}
		).importSeries(insertedQueueItem, worker, { allowStrmSmall: true }, false);

		expect(result.success).toBe(true);
		expect(result.importedFiles[0]?.transferMode).not.toBe('skip-duplicate');

		const files = await testDb.db
			.select()
			.from(episodeFiles)
			.where(eq(episodeFiles.seriesId, seriesId));
		expect(files).toHaveLength(1);
		expect(files[0].infoHash).toBe('new-release-hash-adweb');
		expect(files[0].relativePath).toContain('ADWeb');
	});

	describe('size and media info fallback for local files', () => {
		const FILE_SIZE = 60 * 1024 * 1024;

		function ffprobeOutput(commentaryChannels = 2) {
			return {
				streams: [
					{
						index: 0,
						codec_type: 'video',
						codec_name: 'h264',
						profile: 'High',
						pix_fmt: 'yuv420p',
						width: 1920,
						height: 1080,
						avg_frame_rate: '24000/1001',
						bit_rate: '8000000'
					},
					{
						index: 1,
						codec_type: 'audio',
						codec_name: 'eac3',
						channels: 6,
						bit_rate: '640000',
						disposition: { default: 1 },
						tags: { language: 'eng' }
					},
					{
						index: 2,
						codec_type: 'audio',
						codec_name: 'aac',
						channels: commentaryChannels,
						disposition: { default: 0 },
						tags: { language: 'eng' }
					},
					{
						index: 3,
						codec_type: 'subtitle',
						codec_name: 'subrip',
						disposition: { default: 0 },
						tags: { language: 'eng' }
					}
				],
				chapters: [
					{
						id: 1,
						time_base: '1/1000000000',
						start: 0,
						start_time: '0.000000',
						end: 5400000000000,
						end_time: '5400.000000',
						tags: { title: 'Feature' }
					}
				],
				format: {
					filename: 'probed.mkv',
					nb_streams: 4,
					nb_programs: 0,
					format_name: 'matroska,webm',
					format_long_name: 'Matroska / WebM',
					duration: '5400.000000',
					bit_rate: '8900000',
					probe_score: 100
				}
			};
		}

		/** Media info as the real probe parser builds it from an ffprobe result. */
		async function probeWithRealParser(output: ReturnType<typeof ffprobeOutput>) {
			runFFprobe.mockResolvedValue(output);
			const info = await realMediaInfoService.extractMediaInfo('/library/probed.mkv');
			if (!info) throw new Error('probe fixture produced no media info');
			return info;
		}

		/** From here on the import probes the downloaded file through the real parser. */
		function downloadProbesAs(output: ReturnType<typeof ffprobeOutput>) {
			runFFprobe.mockResolvedValue(output);
			extractMediaInfo.mockImplementation((path: string) =>
				realMediaInfoService.extractMediaInfo(path)
			);
		}

		type StoredMediaInfo = typeof movieFiles.$inferInsert.mediaInfo;

		async function seedMovieWithFile(mediaInfo: StoredMediaInfo, fileOnDisk = true) {
			const movieId = randomUUID();
			await testDb.db.insert(movies).values({
				id: movieId,
				tmdbId: 45,
				title: 'Test Movie',
				year: 2026,
				path: 'Test Movie (2026)',
				rootFolderId: ROOT_FOLDER_ID,
				hasFile: true
			});
			const existingRelativePath = 'Test Movie (2026) [Bluray-1080p].mkv';
			// No infoHash: the file was scanned in, imported manually or came
			// from usenet. The row is read back from the database by the import,
			// so its media info has been through JSON.
			await testDb.db.insert(movieFiles).values({
				id: randomUUID(),
				movieId,
				relativePath: existingRelativePath,
				size: FILE_SIZE,
				mediaInfo
			});
			// The guard only skips for a row whose file is on disk as recorded.
			if (fileOnDisk) {
				const libraryPath = join(rootDir, 'Test Movie (2026)', existingRelativePath);
				await mkdir(dirname(libraryPath), { recursive: true });
				await writeFile(libraryPath, Buffer.alloc(1, 1));
				await truncate(libraryPath, FILE_SIZE);
			}

			const sourcePath = join(downloadDir, 'Test.Movie.2026.1080p.BluRay.x264-GROUP.mkv');
			await writeFile(sourcePath, Buffer.alloc(1, 1));
			await truncate(sourcePath, FILE_SIZE);

			// A usenet download carries no infoHash either.
			const queueItem = makeQueueItem({
				title: 'Test.Movie.2026.1080p.BluRay.x264-GROUP',
				protocol: 'usenet',
				movieId,
				outputPath: downloadDir
			});
			await testDb.db.insert(downloadQueue).values(queueItem);
			const [insertedQueueItem] = await testDb.db
				.select()
				.from(downloadQueue)
				.where(eq(downloadQueue.id, queueItem.id!));
			return { movieId, existingRelativePath, sourcePath, insertedQueueItem };
		}

		async function runImportMovie(insertedQueueItem: typeof downloadQueue.$inferSelect) {
			const worker = new ImportWorker({
				queueItemId: insertedQueueItem.id,
				mediaType: 'movie',
				title: 'Test Movie'
			});
			return (
				service as unknown as {
					importMovie: (
						queueItem: typeof downloadQueue.$inferSelect,
						worker: InstanceType<typeof ImportWorker>,
						importOptions: Record<string, unknown>,
						canMoveFiles: boolean
					) => Promise<{
						success: boolean;
						importedFiles: Array<{ transferMode: string; destPath: string }>;
					}>;
				}
			).importMovie(insertedQueueItem, worker, {}, false);
		}

		beforeEach(() => {
			runFFprobe.mockReset();
		});

		it('skips the transfer when size and probed media info match a library file', async () => {
			const { movieId, existingRelativePath, sourcePath, insertedQueueItem } =
				await seedMovieWithFile(await probeWithRealParser(ffprobeOutput()));
			downloadProbesAs(ffprobeOutput());

			const result = await runImportMovie(insertedQueueItem);

			expect(result.success).toBe(true);
			expect(result.importedFiles[0]?.transferMode).toBe('skip-duplicate');
			await expect(access(sourcePath)).resolves.toBeUndefined();
			const files = await testDb.db
				.select()
				.from(movieFiles)
				.where(eq(movieFiles.movieId, movieId));
			expect(files).toHaveLength(1);
			expect(files[0].relativePath).toBe(existingRelativePath);
		});

		it('skips the transfer when the library row was probed before the track inventory existed', async () => {
			const {
				streams: _streams,
				chapters: _chapters,
				...summaryOnly
			} = await probeWithRealParser(ffprobeOutput());
			const { movieId, existingRelativePath, insertedQueueItem } =
				await seedMovieWithFile(summaryOnly);
			downloadProbesAs(ffprobeOutput());

			const result = await runImportMovie(insertedQueueItem);

			expect(result.success).toBe(true);
			expect(result.importedFiles[0]?.transferMode).toBe('skip-duplicate');
			const files = await testDb.db
				.select()
				.from(movieFiles)
				.where(eq(movieFiles.movieId, movieId));
			expect(files).toHaveLength(1);
			expect(files[0].relativePath).toBe(existingRelativePath);
			// The row is refreshed with the probe of the identical download.
			expect(files[0].mediaInfo?.streams?.audio).toHaveLength(2);
		});

		it('transfers a file of the same size that differs in one audio track', async () => {
			const { insertedQueueItem } = await seedMovieWithFile(
				await probeWithRealParser(ffprobeOutput())
			);
			downloadProbesAs(ffprobeOutput(6));

			const result = await runImportMovie(insertedQueueItem);

			expect(result.success).toBe(true);
			expect(result.importedFiles[0]?.transferMode).not.toBe('skip-duplicate');
			await expect(access(result.importedFiles[0]!.destPath)).resolves.toBeUndefined();
		});

		it('transfers when the matching row has lost its file', async () => {
			// Size and probed media info match, but the row is all there is.
			const { insertedQueueItem } = await seedMovieWithFile(
				await probeWithRealParser(ffprobeOutput()),
				false
			);
			downloadProbesAs(ffprobeOutput());

			const result = await runImportMovie(insertedQueueItem);

			expect(result.success).toBe(true);
			expect(result.importedFiles[0]?.transferMode).not.toBe('skip-duplicate');
			expect((await stat(result.importedFiles[0]!.destPath)).size).toBe(FILE_SIZE);
		});

		it('skips the transfer of an episode file the library already has', async () => {
			const seriesId = randomUUID();
			await testDb.db.insert(series).values({
				id: seriesId,
				tmdbId: 9200,
				title: 'Test Show',
				year: 2026,
				path: 'Test Show (2026)',
				rootFolderId: TV_ROOT_FOLDER_ID,
				seasonFolder: true
			});
			await testDb.db.insert(seasons).values({ seriesId, seasonNumber: 1 });
			const [episode] = await testDb.db
				.insert(episodes)
				.values({ seriesId, seasonNumber: 1, episodeNumber: 1, title: 'Pilot', hasFile: true })
				.returning();
			const existingRelativePath = 'Season 01/Test Show (2026) - S01E01 - Pilot.mkv';
			await testDb.db.insert(episodeFiles).values({
				id: randomUUID(),
				seriesId,
				seasonNumber: 1,
				episodeIds: [episode.id],
				relativePath: existingRelativePath,
				size: FILE_SIZE,
				mediaInfo: await probeWithRealParser(ffprobeOutput())
			});
			const libraryPath = join(tvRootDir, 'Test Show (2026)', existingRelativePath);
			await mkdir(dirname(libraryPath), { recursive: true });
			await writeFile(libraryPath, Buffer.alloc(1, 1));
			await truncate(libraryPath, FILE_SIZE);

			const sourcePath = join(downloadDir, 'Test.Show.S01E01.1080p.WEB-DL.x264-GROUP.mkv');
			await writeFile(sourcePath, Buffer.alloc(1, 1));
			await truncate(sourcePath, FILE_SIZE);

			const queueItem = makeQueueItem({
				title: 'Test.Show.S01E01.1080p.WEB-DL.x264-GROUP',
				protocol: 'usenet',
				seriesId,
				seasonNumber: 1,
				episodeIds: [episode.id],
				outputPath: downloadDir
			});
			await testDb.db.insert(downloadQueue).values(queueItem);
			const [insertedQueueItem] = await testDb.db
				.select()
				.from(downloadQueue)
				.where(eq(downloadQueue.id, queueItem.id!));
			downloadProbesAs(ffprobeOutput());

			const worker = new ImportWorker({
				queueItemId: queueItem.id!,
				mediaType: 'episode',
				title: 'Test Show'
			});
			const result = await (
				service as unknown as {
					importSeries: (
						queueItem: typeof downloadQueue.$inferSelect,
						worker: InstanceType<typeof ImportWorker>,
						importOptions: Record<string, unknown>,
						canMoveFiles: boolean
					) => Promise<{
						success: boolean;
						importedFiles: Array<{ transferMode: string }>;
						failedFiles: unknown[];
					}>;
				}
			).importSeries(insertedQueueItem, worker, {}, false);

			expect(result.success).toBe(true);
			expect(result.failedFiles).toHaveLength(0);
			expect(result.importedFiles).toHaveLength(1);
			expect(result.importedFiles[0]?.transferMode).toBe('skip-duplicate');
			await expect(access(sourcePath)).resolves.toBeUndefined();
			const files = await testDb.db
				.select()
				.from(episodeFiles)
				.where(eq(episodeFiles.seriesId, seriesId));
			expect(files).toHaveLength(1);
			expect(files[0].relativePath).toBe(existingRelativePath);
		});
	});

	describe('undelivered acquisition scope (issue #653)', () => {
		/**
		 * Reproduces the exact #653 loop: the library's season 1 metadata runs
		 * to E04, E01-E02 are already owned (infoHash-identical rows from the
		 * same cour pack), and the daily missing-content search grabs that
		 * same "S01" pack for the missing E03-E04 tail. Every file in the
		 * download dedup-skips against E01-E02, the queue item used to close
		 * as cleanly imported, and the search re-grabbed the pack forever.
		 */
		async function seedCourPackScenario(
			targetedEpisodeNumbers: number[],
			ownedEpisodeNumbers: number[] = [1, 2]
		) {
			const seriesId = randomUUID();
			await testDb.db.insert(series).values({
				id: seriesId,
				tmdbId: 9100,
				title: 'Solo Leveling',
				year: 2024,
				path: 'Solo Leveling (2024)',
				rootFolderId: TV_ROOT_FOLDER_ID,
				seasonFolder: true
			});
			const seasonId = randomUUID();
			await testDb.db.insert(seasons).values({ id: seasonId, seriesId, seasonNumber: 1 });

			const insertedEpisodes: Array<typeof episodes.$inferSelect> = [];
			for (let episodeNumber = 1; episodeNumber <= 4; episodeNumber++) {
				const [ep] = await testDb.db
					.insert(episodes)
					.values({
						seriesId,
						seasonId,
						seasonNumber: 1,
						episodeNumber,
						title: `Episode ${episodeNumber}`,
						monitored: true,
						hasFile: false
					})
					.returning();
				insertedEpisodes.push(ep);
			}

			// Library already holds E01 and E02 from this exact pack, as rows
			// and as files: the guard only skips for a file that is really there.
			await mkdir(join(tvRootDir, 'Solo Leveling (2024)', 'Season 01'), { recursive: true });
			for (const episodeNumber of ownedEpisodeNumbers) {
				const ep = insertedEpisodes[episodeNumber - 1]!;
				const relativePath = `Season 01/Solo Leveling (2024) - S01E${String(episodeNumber).padStart(2, '0')} - Episode ${episodeNumber}.mkv`;
				await testDb.db.insert(episodeFiles).values({
					id: randomUUID(),
					seriesId,
					seasonNumber: 1,
					episodeIds: [ep.id],
					relativePath,
					size: 60 * 1024 * 1024,
					infoHash: 'cour-pack-hash'
				});
				const libraryPath = join(tvRootDir, 'Solo Leveling (2024)', relativePath);
				await writeFile(libraryPath, Buffer.alloc(1, 1));
				await truncate(libraryPath, 60 * 1024 * 1024);
				await testDb.db.update(episodes).set({ hasFile: true }).where(eq(episodes.id, ep.id));
			}

			// The download itself only ever contained E01 and E02.
			for (const episodeNumber of [1, 2]) {
				const path = join(
					downloadDir,
					`Solo.Leveling.S01E${String(episodeNumber).padStart(2, '0')}.1080p.BluRay.x265.DarQ-HONE.mkv`
				);
				await writeFile(path, Buffer.alloc(1, 1));
				await truncate(path, 60 * 1024 * 1024);
			}

			const targetedEpisodeIds = targetedEpisodeNumbers.map((n) => insertedEpisodes[n - 1]!.id);
			const queueItem = makeQueueItem({
				title: 'Solo.Leveling.2024.S01.1080p.BluRay.x265.DDP.5.1.MULTI.DarQ-HONE',
				seriesId,
				seasonNumber: 1,
				episodeIds: targetedEpisodeIds,
				infoHash: 'cour-pack-hash',
				isAutomatic: true,
				protocol: 'usenet',
				outputPath: downloadDir
			});
			await testDb.db.insert(downloadQueue).values(queueItem);
			const [insertedQueueItem] = await testDb.db
				.select()
				.from(downloadQueue)
				.where(eq(downloadQueue.id, queueItem.id!));

			return { seriesId, insertedEpisodes, insertedQueueItem, targetedEpisodeIds };
		}

		async function runImportSeries(insertedQueueItem: typeof downloadQueue.$inferSelect) {
			const worker = new ImportWorker({
				queueItemId: insertedQueueItem.id,
				mediaType: 'episode',
				title: 'Solo Leveling'
			});
			return (
				service as unknown as {
					importSeries: (
						queueItem: typeof downloadQueue.$inferSelect,
						worker: InstanceType<typeof ImportWorker>,
						importOptions: Record<string, unknown>,
						canMoveFiles: boolean
					) => Promise<{
						success: boolean;
						importedFiles: Array<{ transferMode: string }>;
						failedFiles: unknown[];
					}>;
				}
			).importSeries(insertedQueueItem, worker, {}, false);
		}

		it('blocklists an automatic season-pack grab that delivers none of its targeted episodes', async () => {
			const { seriesId, insertedEpisodes, insertedQueueItem, targetedEpisodeIds } =
				await seedCourPackScenario([3, 4]);

			const result = await runImportSeries(insertedQueueItem);

			// The pack's files dedup-skip against the owned E01/E02 rows, so
			// the import itself still completes cleanly.
			expect(result.success).toBe(true);
			expect(result.failedFiles).toHaveLength(0);
			expect(result.importedFiles.every((f) => f.transferMode === 'skip-duplicate')).toBe(true);
			expect(markImported).toHaveBeenCalledWith(
				insertedQueueItem.id,
				join(tvRootDir, 'Solo Leveling (2024)'),
				'usenet'
			);

			// ...but the release is remembered as unable to satisfy this scope.
			const entries = await testDb.db
				.select()
				.from(blocklist)
				.where(eq(blocklist.seriesId, seriesId));
			expect(entries).toHaveLength(1);
			expect(entries[0].reason).toBe('bad_release');
			expect(entries[0].infoHash).toBe('cour-pack-hash');
			expect(entries[0].episodeIds).toContain(targetedEpisodeIds[0]);
			expect(entries[0].episodeIds).toContain(targetedEpisodeIds[1]);
			expect(entries[0].expiresAt).not.toBeNull();
			expect(entries[0].message).toContain('did not contain any of the 2 requested episodes');

			// The targeted episodes remain missing - untouched, not mislinked.
			for (const episodeNumber of [3, 4]) {
				const [row] = await testDb.db
					.select()
					.from(episodes)
					.where(eq(episodes.id, insertedEpisodes[episodeNumber - 1]!.id));
				expect(row.hasFile).toBe(false);
			}
		});

		it('does not blocklist when the pack delivers at least one targeted episode', async () => {
			// E01 is missing and in the pack; E02 is in the library already.
			const { seriesId, insertedQueueItem } = await seedCourPackScenario([1, 3], [2]);

			const result = await runImportSeries(insertedQueueItem);

			expect(result.success).toBe(true);
			expect(result.importedFiles.map((file) => file.transferMode).sort()).toEqual([
				'hardlink',
				'skip-duplicate'
			]);
			const entries = await testDb.db
				.select()
				.from(blocklist)
				.where(eq(blocklist.seriesId, seriesId));
			expect(entries).toHaveLength(0);
		});

		/**
		 * The upgrade search takes a pack for every aired episode of the season,
		 * so the episodes whose file it cannot improve are requested as well.
		 */
		describe('a pack taken for the whole season', () => {
			const WHOLE_SEASON = [1, 2, 3, 4];

			async function blocklistEntries(seriesId: string) {
				return testDb.db.select().from(blocklist).where(eq(blocklist.seriesId, seriesId));
			}

			it('blocklists it when the library already had every file it holds', async () => {
				const { seriesId, insertedQueueItem, targetedEpisodeIds } =
					await seedCourPackScenario(WHOLE_SEASON);

				const result = await runImportSeries(insertedQueueItem);

				expect(result.success).toBe(true);
				expect(result.importedFiles.every((f) => f.transferMode === 'skip-duplicate')).toBe(true);
				const entries = await blocklistEntries(seriesId);
				expect(entries).toHaveLength(1);
				expect(entries[0].reason).toBe('bad_release');
				expect(entries[0].episodeIds).toEqual(targetedEpisodeIds);
				expect(entries[0].expiresAt).not.toBeNull();
				expect(entries[0].message).toContain('had nothing new for the 4 requested episodes');
				expect(entries[0].message).toContain('2 file(s) mapped to episodes already in the library');
			});

			it('does not blocklist it when it brings one episode the library lacked', async () => {
				const { seriesId, insertedQueueItem } = await seedCourPackScenario(WHOLE_SEASON, [2]);

				const result = await runImportSeries(insertedQueueItem);

				expect(result.success).toBe(true);
				expect(await blocklistEntries(seriesId)).toHaveLength(0);
			});

			it('does not blocklist it when it brings an episode that was not asked for', async () => {
				// An episode without an air date is not among the aired ones. E02 is left out here.
				const { seriesId, insertedQueueItem } = await seedCourPackScenario([1, 3, 4], [1]);

				const result = await runImportSeries(insertedQueueItem);

				expect(result.importedFiles.map((f) => f.transferMode).sort()).toEqual([
					'hardlink',
					'skip-duplicate'
				]);
				expect(await blocklistEntries(seriesId)).toHaveLength(0);
			});

			it.each([{ requested: [3] }, { requested: WHOLE_SEASON }])(
				'does not blocklist it when a copy gives an episode its first file, for $requested',
				async ({ requested }) => {
					const { seriesId, insertedEpisodes, insertedQueueItem } =
						await seedCourPackScenario(requested);
					// The library has this very file, as E02 alone.
					await rename(
						join(downloadDir, 'Solo.Leveling.S01E02.1080p.BluRay.x265.DarQ-HONE.mkv'),
						join(downloadDir, 'Solo.Leveling.S01E02E03.1080p.BluRay.x265.DarQ-HONE.mkv')
					);

					const result = await runImportSeries(insertedQueueItem);

					expect(result.importedFiles.map((f) => f.transferMode)).toEqual([
						'skip-duplicate',
						'skip-duplicate'
					]);
					const third = testDb.db
						.select()
						.from(episodes)
						.where(eq(episodes.id, insertedEpisodes[2]!.id))
						.get();
					expect(third?.hasFile).toBe(true);
					expect(await blocklistEntries(seriesId)).toHaveLength(0);
				}
			);

			it('does not blocklist it for files an earlier try of the same download imported', async () => {
				const { seriesId, insertedQueueItem } = await seedCourPackScenario(WHOLE_SEASON);
				// The download was grabbed before the library got the two files.
				const grabbed = { ...insertedQueueItem, addedAt: '2020-01-01T00:00:00.000Z' };

				const result = await runImportSeries(grabbed);

				expect(result.importedFiles.every((f) => f.transferMode === 'skip-duplicate')).toBe(true);
				expect(await blocklistEntries(seriesId)).toHaveLength(0);
			});

			it('does not blocklist it when a file in the library has no date', async () => {
				const { seriesId, insertedQueueItem } = await seedCourPackScenario(WHOLE_SEASON);
				await testDb.db
					.update(episodeFiles)
					.set({ dateAdded: null })
					.where(eq(episodeFiles.seriesId, seriesId));

				await runImportSeries(insertedQueueItem);

				expect(await blocklistEntries(seriesId)).toHaveLength(0);
			});

			it('blocklists it when it holds a second file for an episode the library had', async () => {
				const { seriesId, insertedQueueItem } = await seedCourPackScenario(WHOLE_SEASON);
				// Skipping the first copy of E01 writes today's date onto its row.
				const second = join(
					downloadDir,
					'Solo.Leveling.S01E01.PROPER.1080p.BluRay.x265.DarQ-HONE.mkv'
				);
				await writeFile(second, Buffer.alloc(1, 1));
				await truncate(second, 61 * 1024 * 1024);

				const result = await runImportSeries(insertedQueueItem);

				expect(result.importedFiles.map((f) => f.transferMode)).toEqual([
					'skip-duplicate',
					'skip-duplicate',
					'skip-duplicate'
				]);
				expect(await blocklistEntries(seriesId)).toHaveLength(1);
			});

			it('blocklists it when the files are dated at the very moment of the grab', async () => {
				const { seriesId, insertedQueueItem } = await seedCourPackScenario(WHOLE_SEASON);
				await testDb.db
					.update(episodeFiles)
					.set({ dateAdded: insertedQueueItem.addedAt })
					.where(eq(episodeFiles.seriesId, seriesId));

				await runImportSeries(insertedQueueItem);

				expect(await blocklistEntries(seriesId)).toHaveLength(1);
			});

			it('does not blocklist it when the download has no date', async () => {
				const { seriesId, insertedQueueItem } = await seedCourPackScenario(WHOLE_SEASON);

				await runImportSeries({ ...insertedQueueItem, addedAt: null });

				expect(await blocklistEntries(seriesId)).toHaveLength(0);
			});

			it('does not blocklist it when it replaces the file of one episode', async () => {
				const { seriesId, insertedEpisodes, insertedQueueItem } =
					await seedCourPackScenario(WHOLE_SEASON);
				// E01 of the library is another release, so the pack's file is no copy
				// of it. It lies where the import writes: its row gets the new file.
				const seriesFolder = join(tvRootDir, 'Solo Leveling (2024)');
				const destination =
					'Season 01/Solo Leveling (2024) - S01E01 - Episode 1 [Bluray-1080p][DD+ 5.1][x265]-HONE.mkv';
				const filesOfSeries = () =>
					testDb.db.select().from(episodeFiles).where(eq(episodeFiles.seriesId, seriesId));
				const old = (await filesOfSeries()).find((file) =>
					file.episodeIds?.includes(insertedEpisodes[0]!.id)
				)!;
				await rename(join(seriesFolder, old.relativePath), join(seriesFolder, destination));
				await truncate(join(seriesFolder, destination), 10 * 1024 * 1024);
				await testDb.db
					.update(episodeFiles)
					.set({ relativePath: destination, infoHash: 'an-older-release', size: 10 * 1024 * 1024 })
					.where(eq(episodeFiles.id, old.id));

				const result = await runImportSeries(insertedQueueItem);

				expect(result.importedFiles.map((f) => f.transferMode).sort()).toEqual([
					'hardlink',
					'skip-duplicate'
				]);
				const replaced = (await filesOfSeries()).find((file) => file.id === old.id);
				expect(replaced?.size).toBe(60 * 1024 * 1024);
				expect(await blocklistEntries(seriesId)).toHaveLength(0);
			});

			it('does not blocklist it when the download names no episodes', async () => {
				const { seriesId, insertedQueueItem } = await seedCourPackScenario([]);

				const result = await runImportSeries(insertedQueueItem);

				expect(result.importedFiles.every((f) => f.transferMode === 'skip-duplicate')).toBe(true);
				expect(await blocklistEntries(seriesId)).toHaveLength(0);
			});

			it('says nothing about a manual grab', async () => {
				const { seriesId, insertedQueueItem } = await seedCourPackScenario(WHOLE_SEASON);
				const historyId = await seedFailedHistory(insertedQueueItem);

				await runImportSeries({ ...insertedQueueItem, isAutomatic: false });

				expect(await blocklistEntries(seriesId)).toHaveLength(0);
				expect((await historyRow(historyId)).statusReason).toBeNull();
			});
		});

		it('does not auto-blocklist a manual grab, even on zero delivery', async () => {
			const { seriesId, insertedQueueItem } = await seedCourPackScenario([3, 4]);
			await testDb.db
				.update(downloadQueue)
				.set({ isAutomatic: false })
				.where(eq(downloadQueue.id, insertedQueueItem.id));
			// Re-select: importSeries reads isAutomatic off the passed row.
			const [manualQueueItem] = await testDb.db
				.select()
				.from(downloadQueue)
				.where(eq(downloadQueue.id, insertedQueueItem.id));

			const result = await runImportSeries(manualQueueItem);

			expect(result.success).toBe(true);
			const entries = await testDb.db
				.select()
				.from(blocklist)
				.where(eq(blocklist.seriesId, seriesId));
			expect(entries).toHaveLength(0);
		});

		/**
		 * An earlier import attempt of the same grab that failed, for example
		 * because the files were not visible yet. The import that follows
		 * converts this row instead of adding a second one.
		 */
		async function seedFailedHistory(queueItem: typeof downloadQueue.$inferSelect) {
			const [row] = await testDb.db
				.insert(downloadHistory)
				.values({
					downloadClientId: queueItem.downloadClientId,
					downloadId: queueItem.downloadId,
					title: queueItem.title,
					protocol: queueItem.protocol,
					seriesId: queueItem.seriesId,
					status: 'failed',
					statusReason: 'No video files found in download',
					grabbedAt: queueItem.addedAt
				})
				.returning({ id: downloadHistory.id });
			return row.id;
		}

		async function historyRow(id: string) {
			const [row] = await testDb.db
				.select()
				.from(downloadHistory)
				.where(eq(downloadHistory.id, id));
			return row;
		}

		it('keeps the undelivered-scope reason when the import converts a failed history row', async () => {
			const { insertedQueueItem } = await seedCourPackScenario([3, 4]);
			const historyId = await seedFailedHistory(insertedQueueItem);

			await runImportSeries(insertedQueueItem);

			const history = await historyRow(historyId);
			expect(history.status).toBe('imported');
			expect(history.statusReason).toEqual(
				expect.stringContaining('did not contain any of the 2 requested episodes')
			);
		});

		it('drops the failure reason when the converting import has no reason of its own', async () => {
			const { insertedQueueItem } = await seedCourPackScenario([1, 3], [2]);
			const historyId = await seedFailedHistory(insertedQueueItem);

			await runImportSeries(insertedQueueItem);

			const history = await historyRow(historyId);
			expect(history.status).toBe('imported');
			expect(history.statusReason).toBeNull();
		});
	});

	/**
	 * The guard decides on database rows. Before it skips a transfer, the file
	 * of the matching row has to be on disk as a regular file of the recorded
	 * size: a row can outlive its file, and a skipped import is reported as
	 * imported, after which the download may be removed.
	 */
	describe('the matching library file must be on disk as recorded', () => {
		const SIZE = 60 * 1024 * 1024;
		// What the mocked probe reports for every download in this file.
		const MEDIA_INFO = { videoCodec: 'hevc', width: 1920, height: 1080 };

		const MATCHES = [
			// The same grab again: the hash decides on its own.
			{ matchedBy: 'infoHash', protocol: 'torrent', infoHash: 'same-grab-hash', mediaInfo: null },
			// No hash on either side, as for every usenet download.
			{
				matchedBy: 'size and media info',
				protocol: 'usenet',
				infoHash: undefined,
				mediaInfo: MEDIA_INFO
			}
		] as const;
		type Match = (typeof MATCHES)[number];
		type OnDisk = 'as recorded' | 'missing' | 'of another size';

		interface ImportOutcome {
			success: boolean;
			importedFiles: Array<{ transferMode: string; destPath: string }>;
			failedFiles: unknown[];
		}

		async function putLibraryFile(path: string, onDisk: OnDisk) {
			if (onDisk === 'missing') return;
			await mkdir(dirname(path), { recursive: true });
			await writeFile(path, Buffer.alloc(1, 1));
			await truncate(path, onDisk === 'as recorded' ? SIZE : SIZE - 1024);
		}

		async function putDownload(name: string) {
			const path = join(downloadDir, name);
			await writeFile(path, Buffer.alloc(1, 1));
			await truncate(path, SIZE);
			return path;
		}

		async function insertQueueItem(overrides: Partial<typeof downloadQueue.$inferInsert>) {
			const queueItem = makeQueueItem({ outputPath: downloadDir, ...overrides });
			await testDb.db.insert(downloadQueue).values(queueItem);
			const [inserted] = await testDb.db
				.select()
				.from(downloadQueue)
				.where(eq(downloadQueue.id, queueItem.id!));
			return inserted;
		}

		async function importMovieWithLibraryFile(
			match: Match,
			onDisk: OnDisk,
			relativePath = 'Test Movie (2026) [Bluray-1080p].mkv'
		) {
			const movieId = randomUUID();
			await testDb.db.insert(movies).values({
				id: movieId,
				tmdbId: 46,
				title: 'Test Movie',
				year: 2026,
				path: 'Test Movie (2026)',
				rootFolderId: ROOT_FOLDER_ID,
				hasFile: true
			});
			const libraryPath = join(rootDir, 'Test Movie (2026)', relativePath);
			await testDb.db.insert(movieFiles).values({
				id: randomUUID(),
				movieId,
				relativePath,
				size: SIZE,
				infoHash: match.infoHash,
				mediaInfo: match.mediaInfo
			});
			await putLibraryFile(libraryPath, onDisk);
			const sourcePath = await putDownload('Test.Movie.2026.1080p.BluRay.x264-GROUP.mkv');
			const queueItem = await insertQueueItem({
				title: 'Test.Movie.2026.1080p.BluRay.x264-GROUP',
				protocol: match.protocol,
				infoHash: match.infoHash,
				movieId
			});

			const worker = new ImportWorker({
				queueItemId: queueItem.id,
				mediaType: 'movie',
				title: 'Test Movie'
			});
			const result = await (
				service as unknown as {
					importMovie: (
						queueItem: typeof downloadQueue.$inferSelect,
						worker: InstanceType<typeof ImportWorker>,
						importOptions: Record<string, unknown>,
						canMoveFiles: boolean
					) => Promise<ImportOutcome>;
				}
			).importMovie(queueItem, worker, {}, false);
			const rows = await testDb.db.select().from(movieFiles).where(eq(movieFiles.movieId, movieId));
			return {
				result,
				worker,
				libraryPath,
				sourcePath,
				rowPaths: rows.map((row) => join(rootDir, 'Test Movie (2026)', row.relativePath))
			};
		}

		async function importEpisodeWithLibraryFile(
			match: Match,
			onDisk: OnDisk,
			relativePath = 'Season 01/Test Show (2026) - S01E01 - Pilot.mkv'
		) {
			const seriesId = randomUUID();
			await testDb.db.insert(series).values({
				id: seriesId,
				tmdbId: 9300,
				title: 'Test Show',
				year: 2026,
				path: 'Test Show (2026)',
				rootFolderId: TV_ROOT_FOLDER_ID,
				seasonFolder: true
			});
			await testDb.db.insert(seasons).values({ seriesId, seasonNumber: 1 });
			const [episode] = await testDb.db
				.insert(episodes)
				.values({ seriesId, seasonNumber: 1, episodeNumber: 1, title: 'Pilot', hasFile: true })
				.returning();
			const libraryPath = join(tvRootDir, 'Test Show (2026)', relativePath);
			await testDb.db.insert(episodeFiles).values({
				id: randomUUID(),
				seriesId,
				seasonNumber: 1,
				episodeIds: [episode.id],
				relativePath,
				size: SIZE,
				infoHash: match.infoHash,
				mediaInfo: match.mediaInfo
			});
			await putLibraryFile(libraryPath, onDisk);
			const sourcePath = await putDownload('Test.Show.S01E01.1080p.WEB-DL.x264-GROUP.mkv');
			const queueItem = await insertQueueItem({
				title: 'Test.Show.S01E01.1080p.WEB-DL.x264-GROUP',
				protocol: match.protocol,
				infoHash: match.infoHash,
				seriesId,
				seasonNumber: 1,
				episodeIds: [episode.id]
			});

			const worker = new ImportWorker({
				queueItemId: queueItem.id,
				mediaType: 'episode',
				title: 'Test Show'
			});
			const result = await (
				service as unknown as {
					importSeries: (
						queueItem: typeof downloadQueue.$inferSelect,
						worker: InstanceType<typeof ImportWorker>,
						importOptions: Record<string, unknown>,
						canMoveFiles: boolean
					) => Promise<ImportOutcome>;
				}
			).importSeries(queueItem, worker, {}, false);
			const rows = await testDb.db
				.select()
				.from(episodeFiles)
				.where(eq(episodeFiles.seriesId, seriesId));
			return {
				result,
				worker,
				libraryPath,
				sourcePath,
				rowPaths: rows.map((row) => join(tvRootDir, 'Test Show (2026)', row.relativePath))
			};
		}

		type Outcome = Awaited<ReturnType<typeof importMovieWithLibraryFile>>;

		function warnedAboutLibraryFile({ worker, libraryPath }: Outcome): boolean {
			return worker.logs.some(
				(entry) => entry.level === 'warn' && entry.message.includes(basename(libraryPath))
			);
		}

		async function expectSkipped(outcome: Outcome) {
			const { result, libraryPath, sourcePath, rowPaths } = outcome;
			expect(result.success).toBe(true);
			expect(result.failedFiles).toHaveLength(0);
			expect(result.importedFiles.map((file) => file.transferMode)).toEqual(['skip-duplicate']);
			expect(rowPaths).toEqual([libraryPath]);
			expect((await stat(libraryPath)).size).toBe(SIZE);
			await expect(access(sourcePath)).resolves.toBeUndefined();
			expect(warnedAboutLibraryFile(outcome)).toBe(false);
		}

		async function expectTransferred(outcome: Outcome) {
			const { result, sourcePath, rowPaths } = outcome;
			expect(result.success).toBe(true);
			expect(result.failedFiles).toHaveLength(0);
			expect(result.importedFiles).toHaveLength(1);
			expect(result.importedFiles[0].transferMode).not.toBe('skip-duplicate');
			// The download really is in the library now, and has a row.
			const destPath = result.importedFiles[0].destPath;
			const onDisk = await stat(destPath);
			expect(onDisk.isFile()).toBe(true);
			expect(onDisk.size).toBe(SIZE);
			expect(rowPaths).toContain(destPath);
			await expect(access(sourcePath)).resolves.toBeUndefined();
			expect(warnedAboutLibraryFile(outcome)).toBe(true);
		}

		describe.each(MATCHES)('when the row matches by $matchedBy', (match) => {
			it('still skips a movie whose file is there', async () => {
				await expectSkipped(await importMovieWithLibraryFile(match, 'as recorded'));
			});

			it.each(['missing', 'of another size'] as const)(
				'transfers a movie whose library file is %s',
				async (onDisk) => {
					await expectTransferred(await importMovieWithLibraryFile(match, onDisk));
				}
			);

			it('still skips an episode whose file is there', async () => {
				await expectSkipped(await importEpisodeWithLibraryFile(match, 'as recorded'));
			});

			it.each(['missing', 'of another size'] as const)(
				'transfers an episode whose library file is %s',
				async (onDisk) => {
					await expectTransferred(await importEpisodeWithLibraryFile(match, onDisk));
				}
			);
		});

		// The usual case of a repeated download: the import writes to the very
		// path the stale row names.
		describe('when the leftover sits where the import writes to', () => {
			const usenet = MATCHES[1];

			async function expectReplacedInPlace(outcome: Outcome) {
				await expectTransferred(outcome);
				expect(outcome.result.importedFiles[0].destPath).toBe(outcome.libraryPath);
				expect(outcome.rowPaths).toEqual([outcome.libraryPath]);
			}

			it('replaces a movie file of another size and keeps one row', async () => {
				await expectReplacedInPlace(
					await importMovieWithLibraryFile(
						usenet,
						'of another size',
						'Test Movie (2026) [Bluray-1080p][x264]-GROUP.mkv'
					)
				);
			});

			it('replaces an episode file of another size and keeps one row', async () => {
				await expectReplacedInPlace(
					await importEpisodeWithLibraryFile(
						usenet,
						'of another size',
						'Season 01/Test Show (2026) - S01E01 - Pilot [WEB-DL-1080p][x264]-GROUP.mkv'
					)
				);
			});
		});
	});
});
