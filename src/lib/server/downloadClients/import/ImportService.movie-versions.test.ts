/**
 * A movie can keep several resolutions. A file name format without the quality
 * gives two versions from one release group the same name, and the transfer
 * overwrites what is at its destination.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, rm, stat, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { createTestDb, clearTestDb, type TestDatabase } from '../../../../test/db-helper';
import {
	downloadClients,
	downloadHistory,
	downloadQueue,
	movieFiles,
	movies,
	rootFolders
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
		markImporting: vi.fn(async () => 'success'),
		markImported: vi.fn(),
		markFailed: vi.fn()
	}
}));

vi.mock('../DownloadClientManager', () => ({
	getDownloadClientManager: () => ({
		getEnabledClients: async () => [],
		getClientInstance: async () => null
	})
}));

vi.mock('#lib/server/library/media-info.js', async (importOriginal) => ({
	...(await importOriginal<typeof import('#lib/server/library/media-info.js')>()),
	mediaInfoService: { extractMediaInfo: async () => ({ videoCodec: 'hevc' }) }
}));

const { ImportService } = await import('./ImportService');
const { ImportWorker } = await import('#lib/server/workers/ImportWorker.js');
const { namingSettingsService } =
	await import('#lib/server/library/naming/NamingSettingsService.js');
const { DEFAULT_SETUP_NAMING_CONFIG } = await import('#lib/naming/setup-presets.js');

const WITHOUT_QUALITY = '{Title} ({Year}){-{ReleaseGroup}}';
const MB = 1024 * 1024;

type Resolution = '2160p' | '1080p';

describe('ImportService with several resolutions of one movie', () => {
	let workDir: string;
	let movieId: string;
	let movieDir: string;
	let grabs = 0;

	beforeEach(async () => {
		clearTestDb(testDb);
		testDb.db.delete(downloadHistory).run();
		workDir = await mkdtemp(join(tmpdir(), 'cinephage-movie-versions-'));
		const root = join(workDir, 'movies');
		movieDir = join(root, 'Example Movie (2020)');
		await mkdir(root);
		testDb.db
			.insert(rootFolders)
			.values({ id: 'root', name: 'Movies', path: root, mediaType: 'movie' })
			.run();
		testDb.db
			.insert(downloadClients)
			.values({
				id: 'client',
				name: 'qbit',
				implementation: 'qbittorrent',
				host: 'localhost',
				port: 8081
			})
			.run();
		movieId = randomUUID();
		testDb.db
			.insert(movies)
			.values({
				id: movieId,
				tmdbId: 7002,
				title: 'Example Movie',
				year: 2020,
				path: 'Example Movie (2020)',
				rootFolderId: 'root',
				desiredQualities: ['2160p', '1080p']
			})
			.run();
		await namingSettingsService.updateConfig({ movieFileFormat: WITHOUT_QUALITY });
		ImportService.resetInstance();
	});

	afterEach(async () => {
		await rm(workDir, { recursive: true, force: true });
	});

	async function importRelease(resolution: Resolution, sizeMb: number) {
		const title = `Example.Movie.2020.${resolution}.BluRay.x265-GROUP`;
		const id = randomUUID();
		const outputPath = join(workDir, 'downloads', id);
		await mkdir(outputPath, { recursive: true });
		const file = join(outputPath, `${title}.mkv`);
		await writeFile(file, 'x');
		await truncate(file, sizeMb * MB);
		testDb.db
			.insert(downloadQueue)
			.values({
				id,
				downloadClientId: 'client',
				downloadId: id,
				protocol: 'torrent',
				status: 'completed',
				outputPath,
				title,
				movieId,
				quality: { resolution },
				// Each one is grabbed after the import before it.
				addedAt: new Date(Date.now() + ++grabs * 60_000).toISOString()
			})
			.run();
		const row = testDb.db.select().from(downloadQueue).where(eq(downloadQueue.id, id)).get()!;
		const service = ImportService.getInstance() as unknown as {
			importMovie: (
				queueItem: typeof row,
				worker: InstanceType<typeof ImportWorker>,
				options: Record<string, unknown>,
				canMoveFiles: boolean
			) => Promise<{ success: boolean; error?: string }>;
		};
		const worker = new ImportWorker({ queueItemId: id, mediaType: 'movie', title });
		expect(await service.importMovie(row, worker, {}, false)).toMatchObject({ success: true });
	}

	/** Name, resolution and size in MB of each file, as recorded and as on disk. */
	async function library() {
		const rows = testDb.db.select().from(movieFiles).where(eq(movieFiles.movieId, movieId)).all();
		expect((await readdir(movieDir)).sort()).toEqual(rows.map((row) => row.relativePath).sort());
		const files = await Promise.all(
			rows.map(async (row) => [
				row.relativePath,
				row.quality?.resolution,
				(await stat(join(movieDir, row.relativePath))).size / MB
			])
		);
		return files.sort((a, b) => String(b[1]).localeCompare(String(a[1])));
	}

	it('keeps both versions when the name format gives them one name', async () => {
		await importRelease('2160p', 80);
		await importRelease('1080p', 60);

		expect(await library()).toEqual([
			['Example Movie (2020)-GROUP.mkv', '2160p', 80],
			['Example Movie (2020)-GROUP - 1080p.mkv', '1080p', 60]
		]);
	});

	it('replaces only the version of the same resolution', async () => {
		await importRelease('2160p', 80);
		await importRelease('1080p', 60);
		await importRelease('1080p', 65);
		await importRelease('2160p', 85);

		expect(await library()).toEqual([
			['Example Movie (2020)-GROUP.mkv', '2160p', 85],
			['Example Movie (2020)-GROUP - 1080p.mkv', '1080p', 65]
		]);
	});

	it('adds nothing to names that already differ', async () => {
		await namingSettingsService.updateConfig({
			movieFileFormat: DEFAULT_SETUP_NAMING_CONFIG.movieFileFormat
		});
		await importRelease('2160p', 80);
		await importRelease('1080p', 60);

		const names = (await library()).map(([name]) => name);
		expect(names).toHaveLength(2);
		for (const name of names) expect(name).not.toMatch(/ - \d+p\.mkv$/);
	});

	it('still replaces the file of a movie that keeps one resolution', async () => {
		testDb.db.update(movies).set({ desiredQualities: null }).run();
		await importRelease('2160p', 80);
		await importRelease('1080p', 60);

		expect(await library()).toEqual([['Example Movie (2020)-GROUP.mkv', '1080p', 60]]);
	});
});
