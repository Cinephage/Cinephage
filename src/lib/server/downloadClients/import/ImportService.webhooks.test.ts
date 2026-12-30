/**
 * The import names the file it wrote in the Radarr/Sonarr webhooks. The paths
 * must be the ones in the library, and nothing on the way to a webhook may
 * fail the import.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { access, mkdtemp, rm, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { createTestDb, clearTestDb, type TestDatabase } from '../../../../test/db-helper';
import {
	arrNotificationConfigs,
	downloadClients,
	downloadQueue,
	episodeFiles,
	episodes,
	movieFiles,
	movies,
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

vi.mock('#lib/server/library/media-info.js', async (importOriginal) => ({
	...(await importOriginal<typeof import('#lib/server/library/media-info.js')>()),
	mediaInfoService: {
		extractMediaInfo: async () => ({ videoCodec: 'hevc', width: 1920, height: 1080 })
	}
}));

const { ImportService } = await import('./ImportService');
const { ImportWorker } = await import('#lib/server/workers/ImportWorker.js');
const arrIds = await import('#lib/server/arr/ArrIdMappingService.js');
const { createNotification } = await import('#lib/server/arr/notifications.js');

const MOVIE_ROOT_ID = 'rf-hook-movies';
const TV_ROOT_ID = 'rf-hook-tv';
const CLIENT_ID = 'dc-hook';
const SIZE = 70 * 1024 * 1024;

type Service = {
	importMovie: (
		queueItem: typeof downloadQueue.$inferSelect,
		worker: InstanceType<typeof ImportWorker>,
		importOptions: Record<string, unknown>,
		canMoveFiles: boolean
	) => Promise<{ success: boolean }>;
	importEpisodeFile: (
		videoFile: { path: string; size: number },
		seriesData: typeof series.$inferSelect,
		rootFolder: typeof rootFolders.$inferSelect,
		queueItem: typeof downloadQueue.$inferSelect,
		canMoveFiles: boolean,
		worker: InstanceType<typeof ImportWorker>,
		importOptions: Record<string, unknown>,
		deferRetirement: boolean
	) => Promise<{ success: boolean }>;
};

describe('ImportService webhooks', () => {
	let workDirs: string[];
	let movieRoot: string;
	let tvRoot: string;
	let downloadDir: string;
	let service: Service;
	const fetchMock = vi.fn<typeof fetch>();

	beforeEach(async () => {
		clearTestDb(testDb);
		testDb.db.delete(arrNotificationConfigs).run();
		fetchMock.mockReset().mockImplementation(async () => new Response(null, { status: 200 }));
		vi.stubGlobal('fetch', fetchMock);

		workDirs = await Promise.all(
			['movies', 'tv', 'downloads'].map((name) =>
				mkdtemp(join(tmpdir(), `cinephage-hook-${name}-`))
			)
		);
		[movieRoot, tvRoot, downloadDir] = workDirs;
		await testDb.db.insert(rootFolders).values([
			{ id: MOVIE_ROOT_ID, name: 'Movies', path: movieRoot, mediaType: 'movie' },
			{ id: TV_ROOT_ID, name: 'TV', path: tvRoot, mediaType: 'tv' }
		]);
		await testDb.db.insert(downloadClients).values({
			id: CLIENT_ID,
			name: 'qbit',
			implementation: 'qbittorrent',
			enabled: true,
			host: 'localhost',
			port: 8080,
			useSsl: false
		});
		for (const app of ['radarr', 'sonarr'] as const) {
			await createNotification(app, {
				name: 'hook',
				onDownload: true,
				fields: [{ name: 'url', value: `http://hooks.test/${app}` }]
			});
		}
		ImportService.resetInstance();
		service = ImportService.getInstance() as unknown as Service;
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
		await Promise.all(workDirs.map((dir) => rm(dir, { recursive: true, force: true })));
	});

	async function addDownload(title: string, values: Partial<typeof downloadQueue.$inferInsert>) {
		const path = join(downloadDir, `${title}.mkv`);
		await writeFile(path, Buffer.alloc(1, 1));
		await truncate(path, SIZE);
		const [queueItem] = await testDb.db
			.insert(downloadQueue)
			.values({
				id: randomUUID(),
				downloadClientId: CLIENT_ID,
				downloadId: 'dl-1',
				title,
				protocol: 'torrent',
				status: 'downloading',
				outputPath: downloadDir,
				...values
			} as typeof downloadQueue.$inferInsert)
			.returning();
		return { path, queueItem };
	}

	async function importMovie() {
		const movieId = randomUUID();
		await testDb.db.insert(movies).values({
			id: movieId,
			tmdbId: 7002,
			title: 'Example Movie',
			year: 2020,
			path: 'Example Movie (2020)',
			rootFolderId: MOVIE_ROOT_ID,
			hasFile: false
		});
		const { queueItem } = await addDownload('Example.Movie.2020.1080p.WEB-DL-GROUP', { movieId });
		const worker = new ImportWorker({
			queueItemId: queueItem.id,
			mediaType: 'movie',
			title: 'Example Movie'
		});
		return service.importMovie(queueItem, worker, {}, false);
	}

	async function importEpisode() {
		const seriesId = randomUUID();
		const [seriesRow] = await testDb.db
			.insert(series)
			.values({
				id: seriesId,
				tmdbId: 9001,
				tvdbId: 4242,
				title: 'Example Show',
				year: 2020,
				path: 'Example Show (2020)',
				rootFolderId: TV_ROOT_ID,
				seasonFolder: true
			})
			.returning();
		await testDb.db.insert(seasons).values({ seriesId, seasonNumber: 1 });
		await testDb.db.insert(episodes).values({ seriesId, seasonNumber: 1, episodeNumber: 2 });
		const { path, queueItem } = await addDownload('Example.Show.S01E02.1080p.WEB-DL-GROUP', {
			seriesId,
			seasonNumber: 1
		});
		const [rootFolder] = await testDb.db
			.select()
			.from(rootFolders)
			.where(eq(rootFolders.id, TV_ROOT_ID));
		const worker = new ImportWorker({
			queueItemId: queueItem.id,
			mediaType: 'episode',
			title: 'Example Show'
		});
		return service.importEpisodeFile(
			{ path, size: SIZE },
			seriesRow,
			rootFolder,
			queueItem,
			false,
			worker,
			{},
			false
		);
	}

	/** The one webhook sent; the import does not wait for it. */
	async function sentWebhook() {
		await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
		const [url, init] = fetchMock.mock.calls[0];
		return { url, payload: JSON.parse(String(init?.body)) };
	}

	it('names the movie file in the library', async () => {
		expect((await importMovie()).success).toBe(true);

		const { url, payload } = await sentWebhook();
		expect(url).toBe('http://hooks.test/radarr');
		const [file] = await testDb.db.select().from(movieFiles);
		const folderPath = join(movieRoot, 'Example Movie (2020)');
		expect(payload.downloadId).toBe('dl-1');
		expect(payload.movie).toMatchObject({
			id: await arrIds.getOrAssignArrId('movie', file.movieId),
			folderPath
		});
		expect(payload.movieFile).toMatchObject({
			id: await arrIds.getOrAssignArrId('movieFile', file.id),
			relativePath: file.relativePath,
			path: join(folderPath, file.relativePath),
			sourcePath: join(downloadDir, 'Example.Movie.2020.1080p.WEB-DL-GROUP.mkv'),
			size: SIZE
		});
		await expect(access(payload.movieFile.path)).resolves.toBeUndefined();
	});

	it('names the episode file and the show folder in the library', async () => {
		expect((await importEpisode()).success).toBe(true);

		const { url, payload } = await sentWebhook();
		expect(url).toBe('http://hooks.test/sonarr');
		const [file] = await testDb.db.select().from(episodeFiles);
		const showPath = join(tvRoot, 'Example Show (2020)');
		expect(payload.downloadId).toBe('dl-1');
		expect(payload.series).toMatchObject({
			id: await arrIds.getOrAssignArrId('series', file.seriesId),
			path: showPath
		});
		expect(payload.episodes).toMatchObject([
			{ id: await arrIds.getOrAssignArrId('episode', file.episodeIds![0]) }
		]);
		expect(payload.episodeFile).toMatchObject({
			id: await arrIds.getOrAssignArrId('episodeFile', file.id),
			relativePath: file.relativePath,
			path: join(showPath, file.relativePath),
			sourcePath: join(downloadDir, 'Example.Show.S01E02.1080p.WEB-DL-GROUP.mkv'),
			size: SIZE
		});
		await expect(access(payload.episodeFile.path)).resolves.toBeUndefined();
	});

	it.each([
		['movieFile', () => importMovie()],
		['episodeFile', () => importEpisode()]
	] as const)('still imports when the %s id cannot be assigned', async (type, runImport) => {
		const assign = vi
			.spyOn(arrIds, 'getOrAssignArrId')
			.mockRejectedValue(new Error('database is locked'));

		expect((await runImport()).success).toBe(true);
		await vi.waitFor(() => expect(assign).toHaveBeenCalledWith(type, expect.any(String)));
		expect(fetchMock).not.toHaveBeenCalled();
	});
});
