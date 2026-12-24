/**
 * What happens to a finished download whose release is proven to be at fault:
 * the real pollClient hands it to the real ImportService, on a real folder and
 * an in-memory database. Fakes: the download client, the search and the
 * notification publisher.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { access, mkdir, mkdtemp, rm, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { createTestDb, destroyTestDb, clearTestDb } from '../../../../test/db-helper';
import {
	blocklist,
	deadDownloadSearches,
	downloadClients,
	downloadHistory,
	downloadQueue,
	episodes,
	importFailures,
	monitoringSettings,
	movies,
	rootFolders,
	seasons,
	series
} from '#lib/server/db/schema.js';
import type { DownloadClient } from '#lib/types/downloadClient.js';
import type { DownloadInfo, IDownloadClient } from '../core/interfaces';

const testDb = createTestDb();

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	},
	get sqlite() {
		return testDb.sqlite;
	},
	initializeDatabase: vi.fn().mockResolvedValue(undefined)
}));

const removeDownload = vi.fn();
let reported: DownloadInfo[] = [];
let clientConfig: DownloadClient;
const instance = {
	getDownloads: async () => reported,
	getDownload: async (id: string) => reported.find((download) => download.id === id) ?? null,
	removeDownload
} as unknown as IDownloadClient;
vi.mock('../DownloadClientManager', () => ({
	getDownloadClientManager: () => ({
		getEnabledClients: async () => [{ client: clientConfig, instance }],
		getClientInstance: async () => instance
	})
}));

const searchForMovie = vi.fn();
const searchBulkEpisodes = vi.fn();
vi.mock('#lib/server/library/searchOnAdd/index.js', () => ({
	searchOnAdd: { searchForMovie, searchBulkEpisodes }
}));

const publishDownloadFailed = vi.fn();
vi.mock('#lib/server/notifications/core/app-events.js', async (importOriginal) => ({
	...(await importOriginal<typeof import('#lib/server/notifications/core/app-events.js')>()),
	publishDownloadFailed: (...args: unknown[]) => publishDownloadFailed(...args)
}));

vi.mock('#lib/server/library/media-info.js', async (importOriginal) => ({
	...(await importOriginal<typeof import('#lib/server/library/media-info.js')>()),
	mediaInfoService: {
		extractMediaInfo: async () => ({ videoCodec: 'hevc', width: 1920, height: 1080 })
	}
}));

const { getDownloadMonitor } = await import('./DownloadMonitorService');
const { importService } = await import('../import');
const { blocklistService } = await import('#lib/server/blocklist/BlocklistService.js');
const { ImportWorker } = await import('#lib/server/workers/index.js');

const CLIENT_ID = randomUUID();
const MOVIE_ROOT_ID = 'rf-release-fault-movies';
const TV_ROOT_ID = 'rf-release-fault-tv';
const MB = 1024 * 1024;
const MOVIE_RELEASE = 'Example.Movie.2024.1080p.WEB-DL-GROUP';
const EPISODE_RELEASE = 'Example.Show.S01E02.1080p.WEB-DL-GROUP';

let baseDir: string;

const exists = (path: string) =>
	access(path).then(
		() => true,
		() => false
	);

beforeEach(async () => {
	clearTestDb(testDb);
	for (const table of [
		blocklist,
		deadDownloadSearches,
		downloadHistory,
		importFailures,
		monitoringSettings
	]) {
		testDb.db.delete(table).run();
	}
	vi.clearAllMocks();
	removeDownload.mockResolvedValue(undefined);
	searchForMovie.mockResolvedValue({ success: true, releaseName: 'Other.Release' });
	searchBulkEpisodes.mockResolvedValue({ results: [], summary: { grabbed: 1 } });
	reported = [];
	baseDir = await mkdtemp(join(tmpdir(), 'cinephage-release-fault-'));
	const client = {
		id: CLIENT_ID,
		name: 'sab',
		implementation: 'sabnzbd' as const,
		enabled: true,
		host: 'localhost',
		port: 8080,
		useSsl: false,
		downloadPathLocal: join(baseDir, 'complete'),
		movieCategory: 'movies',
		tvCategory: 'tv'
	};
	clientConfig = client as unknown as DownloadClient;
	await testDb.db.insert(downloadClients).values(client);
	await testDb.db.insert(rootFolders).values([
		{
			id: MOVIE_ROOT_ID,
			name: 'Movies',
			path: join(baseDir, 'library/movies'),
			mediaType: 'movie'
		},
		{ id: TV_ROOT_ID, name: 'TV', path: join(baseDir, 'library/tv'), mediaType: 'tv' }
	]);
});

afterEach(async () => {
	await rm(baseDir, { recursive: true, force: true });
});

afterAll(() => destroyTestDb(testDb));

async function insertMovie(values: Partial<typeof movies.$inferInsert> = {}) {
	const id = randomUUID();
	await testDb.db.insert(movies).values({
		id,
		tmdbId: Math.floor(Math.random() * 1e6),
		title: 'Example Movie',
		year: 2024,
		path: 'Example Movie (2024)',
		rootFolderId: MOVIE_ROOT_ID,
		monitored: true,
		hasFile: false,
		...values
	});
	return id;
}

/** A monitored series whose only season has the given episodes. */
async function insertShow(
	episodeNumbers: number[],
	values: Partial<typeof series.$inferInsert> = {}
) {
	const seriesId = randomUUID();
	await testDb.db.insert(series).values({
		id: seriesId,
		tmdbId: Math.floor(Math.random() * 1e6),
		title: 'Example Show',
		path: 'Example Show',
		rootFolderId: TV_ROOT_ID,
		monitored: true,
		...values
	});
	const seasonId = randomUUID();
	await testDb.db
		.insert(seasons)
		.values({ id: seasonId, seriesId, seasonNumber: 1, monitored: true });
	const episodeIds = episodeNumbers.map(() => randomUUID());
	await testDb.db.insert(episodes).values(
		episodeNumbers.map((episodeNumber, index) => ({
			id: episodeIds[index],
			seriesId,
			seasonId,
			seasonNumber: 1,
			episodeNumber,
			monitored: true,
			hasFile: false
		}))
	);
	return { seriesId, episodeIds };
}

/** Sparse files: the size counts, the content does not. */
async function writeFiles(dir: string, files: Record<string, number>) {
	for (const [name, sizeMb] of Object.entries(files)) {
		const path = join(dir, name);
		await mkdir(dirname(path), { recursive: true });
		await writeFile(path, 'x');
		await truncate(path, Math.max(1, Math.round(sizeMb * MB)));
	}
}

/** A job the client finished two hours ago, past the default import grace. */
async function insertFinishedDownload(options: {
	files: Record<string, number>;
	row: Partial<typeof downloadQueue.$inferInsert>;
	sizeMb?: number;
	minutesAgo?: number;
}) {
	const id = randomUUID();
	const downloadId = `nzo-${id}`;
	const title = options.row.title ?? MOVIE_RELEASE;
	const dir = join(baseDir, 'complete', options.row.seriesId ? 'tv' : 'movies', `${title}.${id}`);
	await mkdir(dir, { recursive: true });
	await writeFiles(dir, options.files);
	const size = Math.round(
		(options.sizeMb ?? Object.values(options.files).reduce((sum, mb) => sum + mb, 0)) * MB
	);
	const finishedAt = new Date(Date.now() - (options.minutesAgo ?? 120) * 60_000).toISOString();
	await testDb.db.insert(downloadQueue).values({
		id,
		downloadClientId: CLIENT_ID,
		downloadId,
		title,
		protocol: 'usenet',
		status: 'completed',
		progress: '1',
		size,
		outputPath: dir,
		clientDownloadPath: dir,
		addedAt: finishedAt,
		completedAt: finishedAt,
		isAutomatic: true,
		...options.row
	});
	reported.push({
		id: downloadId,
		name: title,
		hash: downloadId,
		progress: 1,
		status: 'completed',
		size,
		downloadSpeed: 0,
		uploadSpeed: 0,
		savePath: dir,
		contentPath: dir,
		canMoveFiles: true,
		canBeRemoved: true
	});
	return { id, dir };
}

async function getRow(id: string) {
	const [row] = await testDb.db.select().from(downloadQueue).where(eq(downloadQueue.id, id));
	return row;
}

/** One poll for the row; returns once the import it requested and its search are done. */
async function poll(id: string) {
	const requested = vi.spyOn(importService, 'requestImport');
	const processed = vi.spyOn(importService, 'processImport');
	const monitor = getDownloadMonitor() as unknown as {
		pollClient(
			client: DownloadClient,
			instance: IDownloadClient,
			rows: (typeof downloadQueue.$inferSelect)[]
		): Promise<number>;
		lastResearch: Promise<void>;
	};
	try {
		await monitor.pollClient(clientConfig, instance, [await getRow(id)]);
		await Promise.all(requested.mock.results.map((result) => result.value));
		await Promise.all(processed.mock.results.map((result) => result.value));
		await monitor.lastResearch;
		await new Promise((resolve) => setImmediate(resolve));
	} finally {
		requested.mockRestore();
		processed.mockRestore();
	}
	return getRow(id);
}

const NO_VIDEO = 'Release fault: no video file in the download';
const TOO_SMALL = 'Release fault: every video in the download is too small to be the real file';
const WRONG_EPISODES = 'Release fault: the files are not the episodes the release title names';

describe('a release proven to be at fault', () => {
	it('fails for good on the first attempt and says why', async () => {
		const movieId = await insertMovie();
		const { id, dir } = await insertFinishedDownload({
			files: { 'readme.txt': 1 },
			row: { movieId }
		});

		const row = await poll(id);

		expect(row).toMatchObject({
			status: 'failed',
			importFailed: true,
			importAttempts: 1,
			errorMessage: `${NO_VIDEO} - blocklisted`
		});
		const history = await testDb.db.select().from(downloadHistory);
		expect(history.map((entry) => entry.statusReason)).toEqual([row.errorMessage]);
		expect(publishDownloadFailed.mock.calls.map(([event]) => event.error)).toEqual([
			row.errorMessage
		]);
		const [movie] = await testDb.db.select().from(movies).where(eq(movies.id, movieId));
		expect(movie.consecutiveFailureCount).toBe(1);

		// The next polls leave the row alone, and so does everything else.
		await poll(id);
		expect((await getRow(id)).importAttempts).toBe(1);
		const reports = await testDb.db.select().from(importFailures);
		expect(reports.map((report) => [report.reason, report.attemptCount])).toEqual([
			['release_fault', 1]
		]);
		expect(removeDownload).not.toHaveBeenCalled();
		expect(searchForMovie).not.toHaveBeenCalled();
		expect(await exists(dir)).toBe(true);
	});

	it('blocklists the release for seven days, as after the last retry', async () => {
		const movieId = await insertMovie();
		const { id } = await insertFinishedDownload({ files: { 'readme.txt': 1 }, row: { movieId } });

		await poll(id);

		const entries = await testDb.db.select().from(blocklist);
		expect(entries).toHaveLength(1);
		expect(entries[0]).toMatchObject({ reason: 'import_failed', movieId, title: MOVIE_RELEASE });
		// The content is at fault, so the entry applies to every indexer.
		expect(
			await blocklistService.isBlocklisted(
				{ title: MOVIE_RELEASE, indexerId: 'another-indexer' },
				{ movieId }
			)
		).toMatchObject({ blocked: true });
		expect(entries[0].message).toContain(NO_VIDEO);
		const hours = (new Date(entries[0].expiresAt!).getTime() - Date.now()) / 3_600_000;
		expect(hours).toBeGreaterThan(24 * 7 - 1);
		expect(hours).toBeLessThanOrEqual(24 * 7);
	});

	it('names the fault of a manual grab but does not blocklist it (#653)', async () => {
		const { id } = await insertFinishedDownload({
			files: { 'readme.txt': 1 },
			row: { movieId: await insertMovie(), isAutomatic: false }
		});

		const row = await poll(id);

		expect(row).toMatchObject({ status: 'failed', importFailed: true, errorMessage: NO_VIDEO });
		expect(await testDb.db.select().from(blocklist)).toHaveLength(0);
	});

	it('recognises a download with nothing but a sample', async () => {
		const { id } = await insertFinishedDownload({
			files: { 'Sample/example-sample.mkv': 30, 'example.nfo': 0 },
			row: { movieId: await insertMovie() }
		});

		expect((await poll(id)).errorMessage).toBe(`${TOO_SMALL} - blocklisted`);
	});

	it('recognises files of another season than the title names', async () => {
		const { seriesId, episodeIds } = await insertShow([1, 2]);
		const { id } = await insertFinishedDownload({
			files: { 'Other.Series.S05E03.1080p.WEB-DL-GROUP.mkv': 70 },
			row: { seriesId, episodeIds: [episodeIds[1]], seasonNumber: 1, title: EPISODE_RELEASE }
		});

		const row = await poll(id);

		expect(row).toMatchObject({
			importFailed: true,
			errorMessage: `${WRONG_EPISODES} - blocklisted`
		});
	});

	it.each([
		['movie', 'no video', { 'readme.txt': 1 }],
		['movie', 'only a sample', { 'Sample/example-sample.mkv': 30 }],
		['series', 'no video', { 'readme.txt': 1 }]
	])('waits out the import grace for a %s folder with %s', async (kind, _case, files) => {
		const { seriesId, episodeIds } = await insertShow([2]);
		const { id } = await insertFinishedDownload({
			files: files as Record<string, number>,
			row:
				kind === 'series'
					? { seriesId, episodeIds, seasonNumber: 1, title: EPISODE_RELEASE }
					: { movieId: await insertMovie() },
			minutesAgo: 5
		});

		expect(await poll(id)).toMatchObject({ status: 'completed', importFailed: false });
	});

	it('does not wait for the import grace when the videos are other episodes', async () => {
		const { seriesId, episodeIds } = await insertShow([1, 2]);
		const { id } = await insertFinishedDownload({
			files: { 'Other.Series.S05E03.1080p.WEB-DL-GROUP.mkv': 70 },
			row: { seriesId, episodeIds: [episodeIds[1]], seasonNumber: 1, title: EPISODE_RELEASE },
			minutesAgo: 5
		});

		expect((await poll(id)).errorMessage).toBe(`${WRONG_EPISODES} - blocklisted`);
	});

	it('is measured against the size of the client, not of the indexer', async () => {
		// The job was finished before any poll saw it running.
		const { id } = await insertFinishedDownload({
			files: { 'readme.txt': 3.5 },
			sizeMb: 5.7,
			row: {
				movieId: await insertMovie(),
				status: 'queued',
				progress: '0',
				size: Math.round(7.1 * MB),
				completedAt: null,
				outputPath: null,
				clientDownloadPath: null
			}
		});

		const seen = await poll(id);
		expect(seen).toMatchObject({ status: 'completed', size: Math.round(5.7 * MB) });

		const finishedAt = new Date(Date.now() - 2 * 3_600_000).toISOString();
		await testDb.db
			.update(downloadQueue)
			.set({ completedAt: finishedAt })
			.where(eq(downloadQueue.id, id));
		expect((await poll(id)).errorMessage).toBe(`${NO_VIDEO} - blocklisted`);
	});

	it('is logged as a routine outcome, an unproven failure as an error', async () => {
		const log = vi.spyOn(ImportWorker.prototype, 'log');
		const failures = () =>
			log.mock.calls
				.filter(([, message]) => /^(Import|Worker) (failed|refused):/.test(message))
				.map(([level, message, data]) => [level, message.split(':')[0], 'stack' in (data ?? {})]);
		try {
			const proven = await insertFinishedDownload({
				files: { 'readme.txt': 1 },
				row: { movieId: await insertMovie() }
			});
			await poll(proven.id);
			expect(failures()).toEqual([
				['info', 'Import refused', false],
				['info', 'Worker failed', false]
			]);

			log.mockClear();
			const unproven = await insertFinishedDownload({
				files: {},
				row: { movieId: await insertMovie() }
			});
			await poll(unproven.id);
			expect(failures()).toEqual([
				['error', 'Import failed', false],
				['error', 'Worker failed', true]
			]);
		} finally {
			log.mockRestore();
		}
	});
});

describe('a failure that is not proven to be the fault of the release', () => {
	async function expectRetryable(id: string) {
		const row = await poll(id);
		expect(row).toMatchObject({ status: 'failed', importFailed: false });
		expect(row.errorMessage).not.toContain('Release fault');
		expect(await testDb.db.select().from(blocklist)).toHaveLength(0);
	}

	it('keeps retrying when most of the download is not in the folder', async () => {
		// The film was moved out by hand; the sample next to it stayed.
		const { id } = await insertFinishedDownload({
			files: { 'Sample/example-sample.mkv': 60 },
			sizeMb: 4000,
			row: { movieId: await insertMovie() }
		});
		await expectRetryable(id);
	});

	it('keeps retrying when the folder is empty', async () => {
		const { id } = await insertFinishedDownload({
			files: {},
			sizeMb: 700,
			row: { movieId: await insertMovie() }
		});
		await expectRetryable(id);
	});

	it('keeps retrying when the folder does not exist', async () => {
		const { id, dir } = await insertFinishedDownload({
			files: { 'readme.txt': 1 },
			row: { movieId: await insertMovie() }
		});
		await rm(dir, { recursive: true });
		await expectRetryable(id);
	});

	it('keeps retrying when the local path is only a guess', async () => {
		const { id } = await insertFinishedDownload({
			files: { 'readme.txt': 1 },
			row: { movieId: await insertMovie() }
		});
		// The client sees its folder elsewhere and no remote path is configured.
		reported[0].contentPath = reported[0].contentPath!.replace(
			join(baseDir, 'complete'),
			'/elsewhere/complete'
		);
		await expectRetryable(id);
		// The guess did find the folder, so it is the mapping that is not trusted.
		expect((await getRow(id)).errorMessage).toBe('No video files found in download');
	});

	it('keeps retrying when the library does not know the episode yet', async () => {
		const { seriesId } = await insertShow([1]);
		const { id } = await insertFinishedDownload({
			files: { 'Example.Show.S02E01.1080p.WEB-DL-GROUP.mkv': 70 },
			row: { seriesId, title: 'Example.Show.S02E01.1080p.WEB-DL-GROUP', seasonNumber: 2 }
		});
		await expectRetryable(id);
	});

	it('keeps retrying an episode with the word sample in its title', async () => {
		const { seriesId, episodeIds } = await insertShow([1, 2]);
		const { id, dir } = await insertFinishedDownload({
			files: { 'Example.Show.S01E02.The.Sample.720p.mkv': 200 },
			row: { seriesId, episodeIds: [episodeIds[1]], seasonNumber: 1, title: EPISODE_RELEASE }
		});
		await expectRetryable(id);
		expect(await exists(dir)).toBe(true);
	});

	it.each([
		['the title of the episode', 'S02E01 - The North Remembers.mkv'],
		['a short form of the show', 'grp-exsh-s02e01.mkv'],
		['a random token', 'x7f9a-s02e01.mkv'],
		['a translated title', 'Beispielserie.S02E01.1080p.mkv']
	])('keeps retrying when the file has the right numbers and %s', async (_name, file) => {
		const { seriesId } = await insertShow([1]);
		const { id } = await insertFinishedDownload({
			files: { [file]: 70 },
			row: { seriesId, title: 'Example.Show.S02.1080p.WEB-DL-GROUP', seasonNumber: 2 }
		});
		await expectRetryable(id);
	});

	it('keeps retrying a pack with an audio and codec token in its title', async () => {
		const { seriesId } = await insertShow([1, 2]);
		const { id } = await insertFinishedDownload({
			files: { 'Example.Show.S01E03.mkv': 70 },
			row: {
				seriesId,
				title: 'Example.Show.S01.1080p.WEB-DL.DD5.1x264-GROUP',
				seasonNumber: 1
			}
		});
		await expectRetryable(id);
	});

	it('does not judge the numbering of an anime series', async () => {
		const { seriesId } = await insertShow([1], { seriesType: 'anime' });
		const { id } = await insertFinishedDownload({
			files: { 'Other.Series.S05E03.1080p.WEB-DL-GROUP.mkv': 70 },
			row: { seriesId, title: EPISODE_RELEASE, seasonNumber: 1 }
		});
		await expectRetryable(id);
	});

	it('leaves a partial import imported', async () => {
		const { seriesId } = await insertShow([1, 2]);
		const { id, dir } = await insertFinishedDownload({
			files: {
				'Example.Show.S01E01.1080p.WEB-DL-GROUP.mkv': 70,
				'Other.Series.S05E03.1080p.WEB-DL-GROUP.mkv': 70
			},
			row: { seriesId, title: 'Example.Show.S01.1080p.WEB-DL-GROUP', seasonNumber: 1 }
		});

		expect((await poll(id)).status).toBe('imported');
		expect(await exists(dir)).toBe(true);
	});
});
