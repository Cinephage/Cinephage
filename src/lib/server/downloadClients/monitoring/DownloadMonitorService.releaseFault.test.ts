/**
 * What happens to a finished download whose release is proven to be at fault:
 * the real pollClient hands it to the real ImportService, on a real folder and
 * an in-memory database. Fakes: the download client, the search and the
 * notification publisher.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { access, mkdir, mkdtemp, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { createTestDb, destroyTestDb, clearTestDb } from '../../../../test/db-helper';
import { asMappedPath } from '../../../../test/path-helper';
import {
	albums,
	artists,
	blocklist,
	deadDownloadSearches,
	downloadClients,
	downloadHistory,
	downloadQueue,
	episodeFiles,
	episodes,
	importFailures,
	mediaItems,
	movieFiles,
	monitoringSettings,
	movies,
	rootFolders,
	seasons,
	series,
	settings
} from '#lib/server/db/schema.js';
import { fileManagementSchema } from '#lib/validation/schemas.js';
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
const { invalidateFileManagementCache, setFileManagementSettings } =
	await import('#lib/server/settings/file-management.js');
const { blocklistService } = await import('#lib/server/blocklist/BlocklistService.js');
const { importService } = await import('../import');
const { musicImportService } = await import('#lib/server/music/MusicImportService.js');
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
		monitoringSettings,
		settings
	]) {
		testDb.db.delete(table).run();
	}
	invalidateFileManagementCache();
	(getDownloadMonitor() as unknown as { deadTorrentSettingsCache: null }).deadTorrentSettingsCache =
		null;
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
	// Windows refuses for a moment to remove a folder whose files were just deleted.
	await rm(baseDir, { recursive: true, force: true, maxRetries: 5 });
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
		name: basename(dir),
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
	return { id, dir: asMappedPath(dir) };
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
const ONLY_JUNK = 'Release fault: the download only has files that cannot hold a video';
const DISC = 'Release fault: the download is an untouched DVD or a disc image';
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

describe('a disc', () => {
	const DVD = {
		'VIDEO_TS/VTS_01_1.VOB': 1024,
		'VIDEO_TS/VTS_01_2.VOB': 1024,
		'VIDEO_TS/VTS_01_3.VOB': 1024,
		'VIDEO_TS/VTS_01_4.VOB': 900
	};
	const DISCS: [string, Record<string, number>][] = [
		['a DVD with four parts', DVD],
		[
			'a DVD with index files and menus',
			{
				...DVD,
				'VIDEO_TS/VIDEO_TS.IFO': 0.1,
				'VIDEO_TS/VIDEO_TS.BUP': 0.1,
				'VIDEO_TS/VTS_01_0.IFO': 0.1,
				'VIDEO_TS/VTS_01_0.VOB': 120
			}
		],
		['a DVD with an unmarked clip', { ...DVD, 'example.mkv': 60 }],
		['a DVD with a making-of', { ...DVD, 'Making.of.mkv': 600 }],
		['a DVD with scans', { ...DVD, 'Scans/cover.jpg': 20 }],
		['a DVD with parity data', { ...DVD, 'example.vol000+01.par2': 300 }],
		['a DVD with packed subtitles', { ...DVD, 'Subs/subs.rar': 12 }],
		['a disc image with a clip', { 'example.iso': 4000, 'clip.mkv': 80 }],
		['a disc image', { 'example.iso': 4000 }]
	];
	const libraryFiles = async () => [
		...(await testDb.db.select().from(movieFiles)),
		...(await testDb.db.select().from(episodeFiles))
	];
	const enableRecovery = () =>
		testDb.db.insert(monitoringSettings).values({ key: 'import_recovery_enabled', value: 'true' });

	it.each(DISCS)('is not imported as a movie: %s', async (_name, files) => {
		const movieId = await insertMovie();
		const { id, dir } = await insertFinishedDownload({
			files,
			row: { movieId, title: 'Example Movie 2024' }
		});

		expect(await poll(id)).toMatchObject({
			status: 'failed',
			importFailed: true,
			importAttempts: 1,
			errorMessage: `${DISC} - blocklisted - files kept: ${dir}`
		});
		expect(await libraryFiles()).toHaveLength(0);
		const [movie] = await testDb.db.select().from(movies).where(eq(movies.id, movieId));
		expect(movie).toMatchObject({ hasFile: false, monitored: true });
		expect(await testDb.db.select().from(blocklist)).toHaveLength(1);
		expect(removeDownload).not.toHaveBeenCalled();
		expect(searchForMovie).not.toHaveBeenCalled();
		expect(await exists(dir)).toBe(true);
	});

	it.each(DISCS)('is searched for again but kept: %s', async (_name, files) => {
		await enableRecovery();
		const { id, dir } = await insertFinishedDownload({
			files,
			row: { movieId: await insertMovie() }
		});

		expect((await poll(id)).errorMessage).toBe(
			`${DISC} - blocklisted, searching for another release - files kept: ${dir}`
		);
		expect(await libraryFiles()).toHaveLength(0);
		expect(searchForMovie).toHaveBeenCalledTimes(1);
		expect(removeDownload).not.toHaveBeenCalled();
		expect(await exists(dir)).toBe(true);
	});

	const TITLES = { 'VIDEO_TS/VTS_01_1.VOB': 900, 'VIDEO_TS/VTS_02_1.VOB': 900 };
	it.each([
		['one episode, cut into parts', EPISODE_RELEASE, DVD, false],
		['one episode, several titles', EPISODE_RELEASE, TITLES, false],
		['a season, several titles', 'Example.Show.S01.PAL.DVD9-GROUP', TITLES, false],
		['a season, several titles, replaced', 'Example.Show.S01.PAL.DVD9-GROUP', TITLES, true]
	])('is not imported as episodes: %s', async (_name, title, files, replace) => {
		if (replace) await enableRecovery();
		const { seriesId, episodeIds } = await insertShow([1, 2]);
		const wanted = title === EPISODE_RELEASE ? [episodeIds[1]] : episodeIds;
		const { id, dir } = await insertFinishedDownload({
			files,
			row: { seriesId, episodeIds: wanted, seasonNumber: 1, title }
		});

		const row = await poll(id);

		expect(row.status).toBe('failed');
		expect(row.errorMessage).toBe(
			`${DISC} - blocklisted` +
				(replace ? ', searching for another release' : '') +
				` - files kept: ${dir}`
		);
		expect(await libraryFiles()).toHaveLength(0);
		expect((await testDb.db.select().from(episodes)).every((e) => !e.hasFile)).toBe(true);
		expect(searchBulkEpisodes).toHaveBeenCalledTimes(replace ? 1 : 0);
		expect(removeDownload).not.toHaveBeenCalled();
	});

	it('says where the files are for a manual grab', async () => {
		await enableRecovery();
		const { id, dir } = await insertFinishedDownload({
			files: DVD,
			row: { movieId: await insertMovie(), isAutomatic: false }
		});

		expect((await poll(id)).errorMessage).toBe(`${DISC} - files kept: ${dir}`);
		expect(searchForMovie).not.toHaveBeenCalled();
	});

	it('says where the files are when nothing is searched for', async () => {
		await enableRecovery();
		const { id, dir } = await insertFinishedDownload({
			files: DVD,
			row: { movieId: await insertMovie({ hasFile: true }) }
		});

		const { errorMessage } = await poll(id);
		expect(errorMessage).toContain(', no other release searched: ');
		expect(errorMessage).toMatch(/ - files kept: /);
		expect(errorMessage?.endsWith(dir)).toBe(true);
		expect(searchForMovie).not.toHaveBeenCalled();
	});

	const EXTRAS_DVD = { 'Extras/VIDEO_TS/VTS_01_1.VOB': 1024, 'Extras/VIDEO_TS/VTS_01_2.VOB': 1024 };
	it.each([
		[
			'named episodes, disc beside them',
			DVD,
			['Example.Show.S01E01.mkv', 'Example.Show.S01E02.mkv'],
			true
		],
		['bare episode numbers, disc beside them', DVD, ['E01.mkv', 'E02.mkv'], true],
		['bare episode numbers, disc in the extras', EXTRAS_DVD, ['E01.mkv', 'E02.mkv'], false]
	])('imports the episodes next to a DVD: %s', async (_name, disc, videos, kept) => {
		const { seriesId, episodeIds } = await insertShow([1, 2]);
		const { id, dir } = await insertFinishedDownload({
			files: { ...disc, ...Object.fromEntries(videos.map((name) => [name, 300])) },
			row: { seriesId, episodeIds, seasonNumber: 1, title: 'Example.Show.S01.1080p.WEB-DL-GROUP' }
		});

		expect((await poll(id)).status).toBe('imported');
		expect(await testDb.db.select().from(episodeFiles)).toHaveLength(2);
		expect(await testDb.db.select().from(blocklist)).toHaveLength(0);
		const [history] = await testDb.db.select().from(downloadHistory);
		if (kept) {
			expect(history.statusReason).toBe(
				`a DVD or disc image next to it was not imported - download folder kept: ${dir}`
			);
			expect(await exists(join(dir, 'VIDEO_TS/VTS_01_1.VOB'))).toBe(true);
		} else {
			expect(history.statusReason).toBeNull();
		}
	});

	it.each([
		['a DVD', DVD, 'VIDEO_TS/VTS_01_1.VOB'],
		['a disc image', { 'example.iso': 4000 }, 'example.iso']
	])(
		'never deletes %s next to the imported film, even with a broken link',
		async (_n, disc, kept) => {
			const { id, dir } = await insertFinishedDownload({
				files: { ...(disc as Record<string, number>), 'Example.Movie.2024.mkv': 700 },
				row: { movieId: await insertMovie() }
			});
			await symlink(join(dir, 'gone'), join(dir, 'link.mkv'));

			expect((await poll(id)).status).toBe('imported');
			// The import does not wait for the clean-up of the folder.
			await new Promise((resolve) => setTimeout(resolve, 200));
			expect(await exists(join(dir, kept))).toBe(true);
		}
	);

	it('waits out the import grace and imports nothing meanwhile', async () => {
		const { id } = await insertFinishedDownload({
			files: DVD,
			row: { movieId: await insertMovie() },
			minutesAgo: 5
		});

		expect(await poll(id)).toMatchObject({ status: 'completed', importFailed: false });
		expect(await libraryFiles()).toHaveLength(0);
	});

	it('imports nothing and retries when the download is not all there', async () => {
		const { id } = await insertFinishedDownload({
			files: DVD,
			sizeMb: 9000,
			row: { movieId: await insertMovie() }
		});

		expect(await poll(id)).toMatchObject({ status: 'failed', importFailed: false });
		expect(await libraryFiles()).toHaveLength(0);
	});

	it.each([
		['a film in one .vob', { 'Example.Movie.1999.vob': 1100 }, 1100],
		['a DVD with its title in one file', { 'VIDEO_TS/VTS_01_1.VOB': 900 }, 900],
		['a small conversion next to a DVD', { ...DVD, 'Example.Movie.2024.mkv': 480 }, 480],
		[
			'a film with a DVD in its extras',
			{
				'film.mkv': 450,
				'Extras/VIDEO_TS/VTS_01_1.VOB': 1024,
				'Extras/VIDEO_TS/VTS_01_2.VOB': 1024
			},
			450
		],
		[
			'the largest stream of a Blu-ray folder',
			{
				'BDMV/index.bdmv': 0,
				'BDMV/STREAM/00001.m2ts': 200,
				'BDMV/STREAM/00800.m2ts': 3000
			},
			3000
		]
	])('still imports %s', async (_name, files, sizeMb) => {
		const movieId = await insertMovie();
		const { id } = await insertFinishedDownload({
			files: files as unknown as Record<string, number>,
			row: { movieId }
		});

		expect((await poll(id)).status).toBe('imported');
		const imported = await testDb.db.select().from(movieFiles);
		expect(imported.map((file) => file.size)).toEqual([sizeMb * MB]);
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

	it('keeps retrying large junk while bad downloads are not replaced', async () => {
		const { id } = await insertFinishedDownload({
			files: { 'padded.txt': 700 },
			row: { movieId: await insertMovie() }
		});
		await expectRetryable(id);
		expect((await getRow(id)).errorMessage).toBe('No video files found in download');
	});

	it('refuses a program as before while bad downloads are not replaced', async () => {
		const { id } = await insertFinishedDownload({
			files: { 'setup.exe': 700 },
			row: { movieId: await insertMovie() }
		});

		expect(await poll(id)).toMatchObject({
			importFailed: true,
			errorMessage: 'Caution: Found potentially dangerous files: setup.exe (.exe)'
		});
		expect(await testDb.db.select().from(blocklist)).toHaveLength(0);
		await vi.waitFor(async () =>
			expect(await testDb.db.select().from(importFailures)).toMatchObject([
				{ reason: 'dangerous_files_detected' }
			])
		);
	});

	describe('with bad downloads being replaced', () => {
		beforeEach(async () => {
			await testDb.db
				.insert(monitoringSettings)
				.values({ key: 'import_recovery_enabled', value: 'true' });
		});

		it.each([
			['a disc image next to unknown data', { 'example.iso': 700, 'example.bin': 700 }],
			['a disc folder without its videos', { 'VIDEO_TS/VIDEO_TS.IFO': 1, 'padded.txt': 700 }],
			['parity data next to junk', { 'example.vol00+01.par2': 1, 'padded.txt': 700 }],
			['an obfuscated name', { a1b2c3d4: 700, 'padded.txt': 700 }],
			['a video that is too small next to junk', { 'example.mkv': 2, 'padded.txt': 700 }]
		])('keeps retrying with %s', async (_name, files) => {
			const { id } = await insertFinishedDownload({
				files: files as Record<string, number>,
				row: { movieId: await insertMovie() }
			});
			await expectRetryable(id);
		});

		it('keeps retrying when junk is less than half of the download', async () => {
			const { id } = await insertFinishedDownload({
				files: { 'padded.txt': 700 },
				sizeMb: 1500,
				row: { movieId: await insertMovie() }
			});
			await expectRetryable(id);
		});

		it('keeps retrying when the large text is a video by its content', async () => {
			const { id, dir } = await insertFinishedDownload({
				files: { 'example.txt': 700 },
				row: { movieId: await insertMovie() }
			});
			await writeFile(join(dir, 'example.txt'), Buffer.from([0x1a, 0x45, 0xdf, 0xa3]));
			await truncate(join(dir, 'example.txt'), 700 * MB);
			await expectRetryable(id);
		});

		it.each([
			['a video', { 'example.mkv': 700, 'setup.exe': 1 }],
			['a small video', { 'example.mkv': 2, 'setup.exe': 700 }],
			['an archive', { 'example.rar': 50, 'setup.exe': 700 }]
		])('refuses dangerous files next to %s without blaming the release', async (_name, files) => {
			const { id } = await insertFinishedDownload({
				files: files as Record<string, number>,
				row: { movieId: await insertMovie() }
			});

			expect(await poll(id)).toMatchObject({
				importFailed: true,
				errorMessage: 'Caution: Found potentially dangerous files: setup.exe (.exe)'
			});
			expect(await testDb.db.select().from(blocklist)).toHaveLength(0);
		});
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

describe('recovery (import_recovery_enabled)', () => {
	const HOUR = 3_600_000;
	const SEARCHING = 'removed from the download client, searching for another release';
	const ONLY_SEARCHING = 'blocklisted, searching for another release';

	async function setMonitoring(key: string, value: string) {
		await testDb.db.insert(monitoringSettings).values({ key, value });
	}

	beforeEach(() => setMonitoring('import_recovery_enabled', 'true'));

	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	/** An automatic movie grab that contains no video. */
	const insertBadMovieDownload = (
		movieId: string,
		row: Partial<typeof downloadQueue.$inferInsert> = {}
	) => insertFinishedDownload({ files: { 'readme.txt': 1 }, row: { movieId, ...row } });

	async function expectUntouched(id: string, dir: string, reason: string) {
		const row = await poll(id);
		expect(row).toMatchObject({ status: 'failed', importFailed: true });
		expect(row.errorMessage).toContain(`no other release searched: ${reason}`);
		expect(searchForMovie).not.toHaveBeenCalled();
		expect(await exists(dir)).toBe(true);
		expect(await testDb.db.select().from(deadDownloadSearches)).toHaveLength(0);
	}

	it('recognises a fake that is a large file but no video', async () => {
		const { id } = await insertFinishedDownload({
			files: { 'Example.Movie.2024.txt': 700, 'cover.jpg': 1 },
			row: { movieId: await insertMovie() }
		});

		expect(await poll(id)).toMatchObject({
			importFailed: true,
			importAttempts: 1,
			errorMessage: expect.stringMatching(`^${ONLY_JUNK} - blocklisted, `)
		});
	});

	it.each(['movie', 'series'])('names the program a fake %s consists of', async (kind) => {
		const { seriesId, episodeIds } = await insertShow([2]);
		// Dangerous files are refused without a wait, proven fake or not.
		const { id, dir } = await insertFinishedDownload({
			files: { 'Setup.exe': 700, 'readme.txt': 0 },
			row:
				kind === 'series'
					? { seriesId, episodeIds, seasonNumber: 1, title: EPISODE_RELEASE }
					: { movieId: await insertMovie() },
			minutesAgo: 5
		});

		expect(await poll(id)).toMatchObject({
			status: 'failed',
			importFailed: true,
			errorMessage: expect.stringContaining(
				`${ONLY_JUNK}. Caution: Found potentially dangerous files: Setup.exe (.exe) - blocklisted, `
			)
		});
		await vi.waitFor(async () =>
			expect(await testDb.db.select().from(importFailures)).toMatchObject([
				{
					failureStage: 'dangerous_files',
					reason: 'release_fault',
					dangerousFiles: [{ path: join(dir, 'Setup.exe'), extension: '.exe' }]
				}
			])
		);
	});

	it.each(['movie', 'series'])(
		'waits out the import grace for a %s folder with junk',
		async (kind) => {
			const { seriesId, episodeIds } = await insertShow([2]);
			const { id } = await insertFinishedDownload({
				files: { 'padded.txt': 700 },
				row:
					kind === 'series'
						? { seriesId, episodeIds, seasonNumber: 1, title: EPISODE_RELEASE }
						: { movieId: await insertMovie() },
				minutesAgo: 5
			});

			expect(await poll(id)).toMatchObject({ status: 'completed', importFailed: false });
		}
	);

	it('names the junk of a manual grab but does not blocklist or replace it', async () => {
		const { id } = await insertFinishedDownload({
			files: { 'padded.txt': 700 },
			row: { movieId: await insertMovie(), isAutomatic: false }
		});

		expect((await poll(id)).errorMessage).toBe(ONLY_JUNK);
		expect(await testDb.db.select().from(blocklist)).toHaveLength(0);
		expect(searchForMovie).not.toHaveBeenCalled();
	});

	it('removes the job and its data, then searches for another release', async () => {
		const movieId = await insertMovie();
		const { id, dir } = await insertBadMovieDownload(movieId);
		let atSearch: { status: string; blocklisted: number } | undefined;
		searchForMovie.mockImplementation(async () => {
			atSearch = {
				status: (await getRow(id)).status,
				blocklisted: (await testDb.db.select().from(blocklist)).length
			};
			return { success: true };
		});

		const row = await poll(id);

		expect(removeDownload).toHaveBeenCalledExactlyOnceWith(row.downloadId, true);
		expect(await exists(dir)).toBe(false);
		expect(searchForMovie).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ movieId, bypassMonitoring: false })
		);
		// The release is banned and its slot released before the search starts.
		expect(atSearch).toEqual({ status: 'failed', blocklisted: 1 });

		const message = `${NO_VIDEO} - blocklisted, ${SEARCHING}`;
		expect(row).toMatchObject({ status: 'failed', importFailed: true, errorMessage: message });
		const history = await testDb.db.select().from(downloadHistory);
		expect(history.map((entry) => entry.statusReason)).toEqual([message]);
		expect(publishDownloadFailed.mock.calls.map(([event]) => event.error)).toEqual([message]);
	});

	it.each([
		['says that the files are kept when the client only drops the job', true],
		['does not say so when the client deletes them', undefined]
	])('%s', async (_name, keepsFilesOnRemoval) => {
		Object.assign(instance, { keepsFilesOnRemoval });
		try {
			const { id, dir } = await insertBadMovieDownload(await insertMovie(), {
				protocol: 'torrent'
			});

			const row = await poll(id);

			// The fake client never deletes, like one that is still busy with it.
			expect(removeDownload).toHaveBeenCalledExactlyOnceWith(row.downloadId, true);
			expect(row.errorMessage).toBe(
				`${NO_VIDEO} - blocklisted, ${SEARCHING}` +
					(keepsFilesOnRemoval ? ` - files kept: ${dir}` : '')
			);
		} finally {
			Object.assign(instance, { keepsFilesOnRemoval: undefined });
		}
	});

	/** The faults whose download is removed, beside the one without a video. */
	const FAULTS: [string, string, Record<string, number>][] = [
		['only junk', ONLY_JUNK, { 'padded.txt': 700, 'cover.jpg': 1 }],
		['a video that is too small', TOO_SMALL, { 'short.film.mkv': 40 }]
	];
	const PRIVATE = {
		protocol: 'torrent',
		swarmHealth: { isPrivate: true } as typeof downloadQueue.$inferInsert.swarmHealth
	};

	const insertFaultyDownload = async (
		files: Record<string, number>,
		row: Partial<typeof downloadQueue.$inferInsert> = {}
	) => insertFinishedDownload({ files, row: { movieId: await insertMovie(), ...row } });

	it.each(FAULTS)('removes a download with %s, and searches', async (_name, fault, files) => {
		const { id, dir } = await insertFaultyDownload(files);

		const row = await poll(id);

		expect(removeDownload).toHaveBeenCalledExactlyOnceWith(row.downloadId, true);
		expect(await exists(dir)).toBe(false);
		expect(row.errorMessage).toBe(`${fault} - blocklisted, ${SEARCHING}`);
		expect(searchForMovie).toHaveBeenCalledTimes(1);
	});

	it.each(FAULTS)('keeps the folder of %s in copy mode', async (_name, fault, files) => {
		await setFileManagementSettings(fileManagementSchema.parse({ importMode: 'copy' }));
		const { id, dir } = await insertFaultyDownload(files);

		const row = await poll(id);

		expect(removeDownload).toHaveBeenCalledExactlyOnceWith(row.downloadId, false);
		expect(await exists(dir)).toBe(true);
		expect(row.errorMessage).toBe(`${fault} - blocklisted, ${SEARCHING} - files kept: ${dir}`);
	});

	it('removes a fake that consists of a program', async () => {
		const { id, dir } = await insertFaultyDownload({ 'setup.exe': 700 });

		const row = await poll(id);

		expect(removeDownload).toHaveBeenCalledExactlyOnceWith(row.downloadId, true);
		expect(await exists(dir)).toBe(false);
		expect(row.errorMessage).toMatch(/files: setup\.exe \(\.exe\) - blocklisted, removed from/);
		expect(searchForMovie).toHaveBeenCalledTimes(1);
	});

	it('does not remove or replace dangerous files next to a video', async () => {
		const { id, dir } = await insertFaultyDownload({ 'example.mkv': 700, 'setup.exe': 1 });

		expect((await poll(id)).errorMessage).toMatch(/^Caution: /);
		expect(removeDownload).not.toHaveBeenCalled();
		expect(searchForMovie).not.toHaveBeenCalled();
		expect(await exists(dir)).toBe(true);
	});

	it('leaves other episodes and their job alone, and searches', async () => {
		const { seriesId, episodeIds } = await insertShow([1, 2]);
		const { id, dir } = await insertFinishedDownload({
			files: { 'Other.Series.S05E03.1080p.WEB-DL-GROUP.mkv': 70 },
			row: { seriesId, episodeIds: [episodeIds[1]], seasonNumber: 1, title: EPISODE_RELEASE }
		});

		const row = await poll(id);

		expect(removeDownload).not.toHaveBeenCalled();
		expect(await exists(join(dir, 'Other.Series.S05E03.1080p.WEB-DL-GROUP.mkv'))).toBe(true);
		expect(row.errorMessage).toBe(`${WRONG_EPISODES} - ${ONLY_SEARCHING} - files kept: ${dir}`);
		expect(searchBulkEpisodes).toHaveBeenCalledExactlyOnceWith([episodeIds[1]], undefined, {
			searchSource: 'automatic',
			requireMonitored: true
		});
	});

	it('keeps a right episode whose file is numbered in another order', async () => {
		await setFileManagementSettings(fileManagementSchema.parse({ importMode: 'copy' }));
		const { seriesId, episodeIds } = await insertShow([13]);
		const { id, dir } = await insertFinishedDownload({
			files: { 'Example.Show.S02E01.1080p.WEB-DL-GROUP.mkv': 700 },
			row: {
				seriesId,
				episodeIds,
				seasonNumber: 1,
				title: 'Example.Show.S01E13.1080p.WEB-DL-GROUP',
				protocol: 'torrent'
			}
		});

		const row = await poll(id);

		expect(removeDownload).not.toHaveBeenCalled();
		expect(await exists(dir)).toBe(true);
		expect(row.errorMessage).toBe(`${WRONG_EPISODES} - ${ONLY_SEARCHING} - files kept: ${dir}`);
	});

	it.each([
		['junk', { 'Example.Show.S01E01.mkv': 300, 'padded.txt': 700 }],
		[
			'videos that are too small',
			{ 'Example.Show.S01E01.mkv': 12, 'Example.Show.S01E02.mkv': 9, 'Example.Show.S01E03.mkv': 9 }
		]
	])('keeps the rest of a pack that was imported in part, %s', async (_name, files) => {
		const { seriesId, episodeIds } = await insertShow([1, 2, 3]);
		const { id, dir } = await insertFinishedDownload({
			files: files as Record<string, number>,
			row: { seriesId, episodeIds, title: 'Example.Show.S01.1080p.WEB-DL-GROUP' }
		});
		// The first episode is moved into the library, then the attempt fails.
		vi.spyOn(getDownloadMonitor(), 'markImported').mockRejectedValueOnce(
			new Error('database is locked')
		);
		await poll(id);
		expect(await exists(join(dir, 'Example.Show.S01E01.mkv'))).toBe(false);
		expect(await testDb.db.select().from(episodeFiles)).toHaveLength(1);
		await testDb.db
			.update(downloadQueue)
			.set({ status: 'completed' })
			.where(eq(downloadQueue.id, id));

		const row = await poll(id);

		expect(row.errorMessage).toMatch(/^Release fault: /);
		expect(row.errorMessage).toContain(
			`${ONLY_SEARCHING} - job kept: part of the download is already in the library`
		);
		expect(removeDownload).not.toHaveBeenCalled();
		expect(await exists(dir)).toBe(true);
		expect(searchBulkEpisodes).toHaveBeenCalledTimes(1);
		expect([...searchBulkEpisodes.mock.calls[0][0]].sort()).toEqual(episodeIds.slice(1).sort());
	});

	describe('the folder of a usenet job', () => {
		/** The client reports `folder` for a job of that name with only junk in it. */
		async function insertJobIn(folder: string, name: string, files = { 'book.pdf': 700 }) {
			const { id, dir } = await insertFaultyDownload({ 'x.txt': 700 });
			await rm(dir, { recursive: true });
			await writeFiles(folder, files);
			Object.assign(reported.at(-1)!, { name, contentPath: folder, savePath: folder });
			await testDb.db
				.update(downloadQueue)
				.set({ outputPath: folder, clientDownloadPath: folder })
				.where(eq(downloadQueue.id, id));
			return id;
		}

		async function expectFolderKept(id: string, folder: string) {
			const row = await poll(id);
			// The client may still delete what it knows to be the job's.
			expect(removeDownload).toHaveBeenCalledExactlyOnceWith(row.downloadId, true);
			expect(await exists(join(folder, 'book.pdf'))).toBe(true);
			expect(row.errorMessage).toBe(
				`${ONLY_JUNK} - blocklisted, ${SEARCHING} - files kept: ${folder}`
			);
		}

		it('is deleted when it lies below a category folder and is named after the job', async () => {
			const folder = join(baseDir, 'complete/movies/Example.Job');
			const row = await poll(await insertJobIn(folder, 'Example.Job'));

			expect(row.errorMessage).toBe(`${ONLY_JUNK} - blocklisted, ${SEARCHING}`);
			expect(await exists(folder)).toBe(false);
			expect(await exists(dirname(folder))).toBe(true);
		});

		it('is kept when it has another name than the job', async () => {
			const folder = join(baseDir, 'complete/other-category');
			await expectFolderKept(await insertJobIn(folder, 'Example.Job'), asMappedPath(folder));
		});

		it('is kept when no download folder is configured', async () => {
			await testDb.db.update(downloadClients).set({ downloadPathLocal: null });
			clientConfig = { ...clientConfig, downloadPathLocal: null } as unknown as DownloadClient;
			const folder = join(baseDir, 'complete/movies/Example.Job');
			await expectFolderKept(await insertJobIn(folder, 'Example.Job'), folder);
		});

		it('is not judged when it is the category folder', async () => {
			const folder = join(baseDir, 'complete/movies');
			const id = await insertJobIn(folder, 'movies');

			await importService.processImport(id);

			expect((await getRow(id)).errorMessage).toBe('No video files found in download');
			expect(removeDownload).not.toHaveBeenCalled();
			expect(await exists(join(folder, 'book.pdf'))).toBe(true);
		});
	});

	it.each(['copy', 'symlink'])('deletes the data of a torrent in %s mode as well', async (mode) => {
		await setFileManagementSettings(
			fileManagementSchema.parse({ importMode: mode as 'copy' | 'symlink' })
		);
		const { id } = await insertFaultyDownload({ 'padded.txt': 700 }, { protocol: 'torrent' });

		const row = await poll(id);

		expect(removeDownload).toHaveBeenCalledExactlyOnceWith(row.downloadId, true);
	});

	it('does not touch the junk of a movie that has a file', async () => {
		const { id, dir } = await insertFaultyDownload(
			{ 'padded.txt': 700 },
			{ movieId: await insertMovie({ hasFile: true }), isUpgrade: true }
		);
		await expectUntouched(id, dir, 'no automatic search for this item');
		expect(removeDownload).not.toHaveBeenCalled();
	});

	it('searches although the job of a small video has to stay', async () => {
		const { id, dir } = await insertFaultyDownload({ 'short.film.mkv': 40 }, PRIVATE);

		const row = await poll(id);

		expect(removeDownload).not.toHaveBeenCalled();
		expect(await exists(dir)).toBe(true);
		expect(row.errorMessage).toBe(
			`${TOO_SMALL} - ${ONLY_SEARCHING} - job kept: the torrent is from a private tracker` +
				` - files kept: ${dir}`
		);
		expect(searchForMovie).toHaveBeenCalledTimes(1);
	});

	it('searches and keeps the files when the client does not remove a small video', async () => {
		removeDownload.mockRejectedValue(new Error('connection refused'));
		const { id, dir } = await insertFaultyDownload({ 'short.film.mkv': 40 });

		expect((await poll(id)).errorMessage).toBe(
			`${TOO_SMALL} - ${ONLY_SEARCHING} - job kept: the download client did not confirm the` +
				` removal - files kept: ${dir}`
		);
		expect(await exists(dir)).toBe(true);
		expect(searchForMovie).toHaveBeenCalledTimes(1);
	});

	it('does not touch junk from a private tracker', async () => {
		const { id, dir } = await insertFaultyDownload({ 'padded.txt': 700 }, PRIVATE);
		await expectUntouched(id, dir, 'the torrent is from a private tracker');
		expect(removeDownload).not.toHaveBeenCalled();
	});

	it('does not touch an episode with the word sample in its title', async () => {
		const { seriesId, episodeIds } = await insertShow([1, 2]);
		const { id, dir } = await insertFinishedDownload({
			files: { 'Example.Show.S01E02.The.Sample.720p.mkv': 200 },
			row: { seriesId, episodeIds: [episodeIds[1]], seasonNumber: 1, title: EPISODE_RELEASE }
		});

		expect(await poll(id)).toMatchObject({ status: 'failed', importFailed: false });
		expect(removeDownload).not.toHaveBeenCalled();
		expect(searchBulkEpisodes).not.toHaveBeenCalled();
		expect(await exists(dir)).toBe(true);
	});

	it('keeps the usenet folder in copy mode', async () => {
		await setFileManagementSettings(fileManagementSchema.parse({ importMode: 'copy' }));
		const { id, dir } = await insertBadMovieDownload(await insertMovie());

		const row = await poll(id);

		expect(removeDownload).toHaveBeenCalledExactlyOnceWith(row.downloadId, false);
		expect(await exists(dir)).toBe(true);
		expect(row.errorMessage).toContain(`files kept: ${dir}`);
	});

	it('only reports a manual grab (#653)', async () => {
		const { id, dir } = await insertBadMovieDownload(await insertMovie(), { isAutomatic: false });

		expect((await poll(id)).errorMessage).toBe(NO_VIDEO);
		expect(removeDownload).not.toHaveBeenCalled();
		expect(searchForMovie).not.toHaveBeenCalled();
		expect(await exists(dir)).toBe(true);
		expect(await testDb.db.select().from(blocklist)).toHaveLength(0);
	});

	it.each([
		['is not monitored', { monitored: false }],
		['has its automatic search paused', { autoSearchPaused: true }],
		['has a file already', { hasFile: true }],
		['reaches the failure cap with this download (#658)', { consecutiveFailureCount: 4 }]
	])('does not touch the download of a movie that %s', async (_name, values) => {
		const { id, dir } = await insertBadMovieDownload(await insertMovie(values));
		await expectUntouched(id, dir, 'no automatic search for this item');
		expect(removeDownload).not.toHaveBeenCalled();
	});

	it('does not touch the download while automatic search is paused globally', async () => {
		await setMonitoring('auto_search_globally_paused', 'true');
		const { id, dir } = await insertBadMovieDownload(await insertMovie());
		await expectUntouched(id, dir, 'no automatic search for this item');
		expect(removeDownload).not.toHaveBeenCalled();
	});

	it('changes nothing when the client cannot remove the job', async () => {
		removeDownload.mockRejectedValue(new Error('connection refused'));
		const { id, dir } = await insertBadMovieDownload(await insertMovie());
		await expectUntouched(id, dir, 'the download client did not confirm the removal');
	});

	it('changes nothing when the release could not be blocklisted', async () => {
		vi.spyOn(blocklistService, 'addToBlocklist').mockImplementation(() => {
			throw new Error('database is locked');
		});
		const { id, dir } = await insertBadMovieDownload(await insertMovie());

		expect((await poll(id)).errorMessage).toBe(NO_VIDEO);
		expect(removeDownload).not.toHaveBeenCalled();
		expect(searchForMovie).not.toHaveBeenCalled();
		expect(await exists(dir)).toBe(true);
	});

	it('leaves a torrent of a private tracker in the client by default', async () => {
		const swarmHealth = { isPrivate: true } as typeof downloadQueue.$inferInsert.swarmHealth;
		const { id, dir } = await insertBadMovieDownload(await insertMovie(), {
			protocol: 'torrent',
			swarmHealth
		});
		await expectUntouched(id, dir, 'the torrent is from a private tracker');
		expect(removeDownload).not.toHaveBeenCalled();
	});

	it('leaves a job that another queue item still uses', async () => {
		const movieId = await insertMovie();
		const { id, dir } = await insertBadMovieDownload(movieId);
		const { downloadId } = await getRow(id);
		await testDb.db.insert(downloadQueue).values({
			id: randomUUID(),
			downloadClientId: CLIENT_ID,
			downloadId,
			title: 'Same job',
			protocol: 'usenet',
			status: 'downloading',
			movieId
		});
		await expectUntouched(id, dir, 'another queue item uses the same download');
		expect(removeDownload).not.toHaveBeenCalled();
	});

	it('does not replace a download that only contains archives', async () => {
		const { id, dir } = await insertFinishedDownload({
			files: { 'example.part01.rar': 50, 'example.part02.rar': 50 },
			row: { movieId: await insertMovie() }
		});

		expect((await poll(id)).errorMessage).toMatch(/^The release only contains archives/);
		expect(removeDownload).not.toHaveBeenCalled();
		expect(searchForMovie).not.toHaveBeenCalled();
		expect(await exists(dir)).toBe(true);
	});

	describe('when it is interrupted', () => {
		const INTERRUPTED =
			`${NO_VIDEO} - blocklisted, replacement interrupted: the download client may still have ` +
			'the job, the next search looks for another release';

		it('has stored what happens before the job is removed', async () => {
			const { id } = await insertBadMovieDownload(await insertMovie());
			let atRemoval: typeof downloadQueue.$inferSelect | undefined;
			removeDownload.mockImplementation(async () => {
				atRemoval = await getRow(id);
			});

			await poll(id);

			expect(atRemoval).toMatchObject({
				status: 'importing',
				importFailed: true,
				errorMessage: INTERRUPTED
			});
		});

		it.each([
			['the job still in the list', true],
			['the job gone from the list', false]
		])('survives a poll during the removal, %s', async (_name, stillListed) => {
			const { id } = await insertBadMovieDownload(await insertMovie());
			const monitor = getDownloadMonitor() as unknown as {
				pollClient(
					client: DownloadClient,
					instance: IDownloadClient,
					rows: (typeof downloadQueue.$inferSelect)[]
				): Promise<number>;
				performStartupSync(): Promise<void>;
				lastResearch: Promise<void>;
			};
			// Rows as a poll that began before the import has read them.
			const stale = [await getRow(id), { ...(await getRow(id)), status: 'importing' }];
			let removing!: () => void;
			const removalStarted = new Promise<void>((resolve) => (removing = resolve));
			// The process is gone as far as this test is concerned: the client only
			// answers at the end, so that the import does not outlive the test.
			let endImport!: (error: Error) => void;
			removeDownload.mockImplementation(() => {
				removing();
				return new Promise((_, reject) => (endImport = reject));
			});
			const processed = vi.spyOn(importService, 'processImport');
			void importService.requestImport(id);
			await removalStarted;

			if (!stillListed) reported = [];
			for (const row of stale) await monitor.pollClient(clientConfig, instance, [row]);
			expect(await getRow(id)).toMatchObject({ status: 'importing', errorMessage: INTERRUPTED });

			reported = [];
			await monitor.performStartupSync();
			await monitor.lastResearch;

			expect(await getRow(id)).toMatchObject({ status: 'failed', errorMessage: INTERRUPTED });
			expect(searchForMovie).toHaveBeenCalledTimes(1);
			await monitor.pollClient(clientConfig, instance, [await getRow(id)]);
			expect(await getRow(id)).toMatchObject({ status: 'failed', errorMessage: INTERRUPTED });
			expect(searchForMovie).toHaveBeenCalledTimes(1);

			endImport(new Error('end of test'));
			await Promise.all(processed.mock.results.map((result) => result.value));
		});

		it('keeps the final message when a poll still has the old row', async () => {
			const { id } = await insertBadMovieDownload(await insertMovie());
			const stale = await getRow(id);
			const final = await poll(id);

			const monitor = getDownloadMonitor() as unknown as {
				updateQueueItem(
					row: typeof downloadQueue.$inferSelect,
					download: DownloadInfo,
					client: DownloadClient
				): Promise<void>;
			};
			await monitor.updateQueueItem({ ...stale, status: 'importing' }, reported[0], clientConfig);

			expect(await getRow(id)).toMatchObject({
				status: 'failed',
				errorMessage: final.errorMessage
			});
			expect(publishDownloadFailed).toHaveBeenCalledTimes(1);
		});

		it('is finished by the next start, with a search', async () => {
			const movieId = await insertMovie();
			const { id } = await insertBadMovieDownload(movieId, {
				status: 'importing',
				importAttempts: 1,
				importFailed: true,
				errorMessage: INTERRUPTED
			});
			reported = [];
			const monitor = getDownloadMonitor() as unknown as {
				performStartupSync(): Promise<void>;
				lastResearch: Promise<void>;
			};

			await monitor.performStartupSync();
			await monitor.lastResearch;

			expect(await getRow(id)).toMatchObject({
				status: 'failed',
				importFailed: true,
				errorMessage: INTERRUPTED
			});
			expect(searchForMovie).toHaveBeenCalledTimes(1);
			const [movie] = await testDb.db.select().from(movies).where(eq(movies.id, movieId));
			expect(movie.consecutiveFailureCount).toBe(1);
		});

		it('says so when the final message cannot be stored', async () => {
			const { id } = await insertBadMovieDownload(await insertMovie());
			vi.spyOn(getDownloadMonitor(), 'markFailed').mockRejectedValueOnce(
				new Error('database is locked')
			);

			expect(await poll(id)).toMatchObject({
				status: 'failed',
				importFailed: true,
				errorMessage: INTERRUPTED
			});
			expect(searchForMovie).not.toHaveBeenCalled();
		});

		it('does not remove the job when the recovery cannot be recorded', async () => {
			const monitor = getDownloadMonitor() as unknown as { rememberSearches(): Promise<void> };
			vi.spyOn(monitor, 'rememberSearches').mockRejectedValueOnce(new Error('database is locked'));
			const { id, dir } = await insertBadMovieDownload(await insertMovie());

			await expectUntouched(id, dir, 'an internal error, see the log');
			expect(removeDownload).not.toHaveBeenCalled();
		});
	});

	it('does not search a second time when the import is retried by hand', async () => {
		// Copy mode, so that the files are still there for the retry.
		await setFileManagementSettings(fileManagementSchema.parse({ importMode: 'copy' }));
		const { id } = await insertFinishedDownload({
			files: { 'short.film.mkv': 40 },
			row: { movieId: await insertMovie() }
		});
		await poll(id);
		await testDb.db
			.update(downloadQueue)
			.set({ status: 'completed', errorMessage: null })
			.where(eq(downloadQueue.id, id));

		await importService.requestImport(id);
		await vi.waitFor(async () => expect((await getRow(id)).status).toBe('failed'));

		expect((await getRow(id)).errorMessage).toBe(
			`${TOO_SMALL} - blocklisted, no other release searched: a replacement was already started for this download`
		);
		expect(removeDownload).toHaveBeenCalledTimes(1);
		expect(searchForMovie).toHaveBeenCalledTimes(1);
	});

	describe('limits', () => {
		it('replaces the same movie three times in 24 hours, then stops', async () => {
			const movieId = await insertMovie();
			for (let recovery = 1; recovery <= 3; recovery++) {
				const { id } = await insertBadMovieDownload(movieId, { title: `Bad.Release.${recovery}` });
				expect((await poll(id)).errorMessage).toContain(SEARCHING);
				expect(searchForMovie).toHaveBeenCalledTimes(recovery);
			}

			const { id, dir } = await insertBadMovieDownload(movieId, { title: 'Bad.Release.4' });
			expect((await poll(id)).errorMessage).toContain(
				'no other release searched: already replaced 3 times in 24 hours'
			);
			expect(searchForMovie).toHaveBeenCalledTimes(3);
			expect(removeDownload).toHaveBeenCalledTimes(3);
			expect(await exists(dir)).toBe(true);
		});

		it('replaces again once the recoveries are older than 24 hours', async () => {
			const movieId = await insertMovie();
			const searchedAt = new Date(Date.now() - 25 * HOUR).toISOString();
			await testDb.db
				.insert(deadDownloadSearches)
				.values([1, 2, 3].map((n) => ({ targetKey: `movie:${movieId}#old-${n}`, searchedAt })));

			const { id } = await insertBadMovieDownload(movieId);
			expect((await poll(id)).errorMessage).toContain(SEARCHING);
			expect(searchForMovie).toHaveBeenCalledTimes(1);
		});

		it('leaves the episodes at the limit out of the search for a pack', async () => {
			const { seriesId, episodeIds } = await insertShow([1, 2]);
			const searchedAt = new Date(Date.now() - 2 * HOUR).toISOString();
			await testDb.db
				.insert(deadDownloadSearches)
				.values(
					[1, 2, 3].map((n) => ({ targetKey: `episode:${episodeIds[0]}#old-${n}`, searchedAt }))
				);
			const { id } = await insertFinishedDownload({
				files: { 'readme.txt': 1 },
				row: { seriesId, episodeIds, title: 'Example.Show.S01.1080p.WEB-DL-GROUP' }
			});

			await poll(id);

			expect(searchBulkEpisodes.mock.calls.map(([ids]) => ids)).toEqual([[episodeIds[1]]]);
		});

		it('replaces at most five downloads in an hour', async () => {
			for (let n = 1; n <= 5; n++) {
				const { id } = await insertBadMovieDownload(await insertMovie());
				expect((await poll(id)).errorMessage).toContain(SEARCHING);
			}

			const { id } = await insertBadMovieDownload(await insertMovie());
			expect((await poll(id)).errorMessage).toContain(
				'no other release searched: 5 downloads were already replaced in the last hour'
			);
			expect(searchForMovie).toHaveBeenCalledTimes(5);
		});

		it('keeps the hourly limit when imports fail at the same time', async () => {
			const rows: (typeof downloadQueue.$inferSelect)[] = [];
			for (let n = 1; n <= 7; n++) {
				rows.push(await getRow((await insertBadMovieDownload(await insertMovie())).id));
			}

			const outcomes = await Promise.all(
				rows.map((row) =>
					getDownloadMonitor().startImportRecovery(row, { removeJob: true, deleteFiles: false })
				)
			);

			expect(outcomes.filter((outcome) => outcome.started)).toHaveLength(5);
			expect(removeDownload).toHaveBeenCalledTimes(5);
		});

		it('keeps apart from the daily searches after a download the client failed', async () => {
			const movieId = await insertMovie();
			const failInClient = async () => {
				const { id } = await insertFinishedDownload({
					files: {},
					sizeMb: 1,
					row: { movieId, title: `Aborted.${randomUUID()}`, status: 'downloading' }
				});
				Object.assign(reported.at(-1)!, { status: 'error', errorMessage: 'Aborted' });
				await poll(id);
				// Only the daily limits are looked at here, not the failure cap.
				await testDb.db.update(movies).set({ consecutiveFailureCount: 0 });
			};

			await poll((await insertBadMovieDownload(movieId)).id);
			expect(searchForMovie).toHaveBeenCalledTimes(1);
			// The recovery did not use up a search of the other path, which still
			// allows exactly three for usenet ...
			for (const searches of [2, 3, 4, 4]) {
				await failInClient();
				expect(searchForMovie).toHaveBeenCalledTimes(searches);
			}
			// ... and did not use up a recovery either.
			await poll((await insertBadMovieDownload(movieId, { title: 'Bad.Release.2' })).id);
			expect(searchForMovie).toHaveBeenCalledTimes(5);
		});
	});

	describe('music', () => {
		/** An automatic album grab without any audio or video in it. */
		async function insertAlbumDownload(
			row: Partial<typeof downloadQueue.$inferInsert> = {},
			files: Record<string, number> = { 'readme.txt': 1 }
		) {
			const mediaItemId = randomUUID();
			const artistId = randomUUID();
			await testDb.db.insert(mediaItems).values({ id: mediaItemId, kind: 'album', title: 'Album' });
			await testDb.db.insert(artists).values({ id: artistId, name: 'Artist' });
			const rootFolderId = randomUUID();
			await testDb.db.insert(rootFolders).values({
				id: rootFolderId,
				name: 'Music',
				path: join(baseDir, 'library/music'),
				mediaType: 'music'
			});
			await testDb.db
				.insert(albums)
				.values({ mediaItemId, artistId, rootFolderId, title: 'Album' });
			return insertFinishedDownload({
				files,
				row: { mediaItemId, title: 'Artist-Album-2024-GROUP', ...row }
			});
		}

		/** Nothing is searched, removed or recorded, and no other blocklist entry is made. */
		async function expectNoRecovery(dir: string, blocklistReasons: string[]) {
			expect(searchForMovie).not.toHaveBeenCalled();
			expect(searchBulkEpisodes).not.toHaveBeenCalled();
			expect(removeDownload).not.toHaveBeenCalled();
			expect(await exists(dir)).toBe(true);
			expect(await testDb.db.select().from(deadDownloadSearches)).toHaveLength(0);
			const banned = await testDb.db.select().from(blocklist);
			expect(banned.map((entry) => entry.reason)).toEqual(blocklistReasons);
		}

		it('leaves a finished album to the music importer', async () => {
			const importAlbum = vi.spyOn(musicImportService, 'importFromQueue');
			const importVideo = vi.spyOn(importService, 'processImport');
			const { id, dir } = await insertAlbumDownload();

			await poll(id);
			await Promise.allSettled(importAlbum.mock.results.map((result) => result.value));

			expect(importAlbum).toHaveBeenCalledExactlyOnceWith(id);
			expect(importVideo).not.toHaveBeenCalled();
			const row = await getRow(id);
			expect(row).toMatchObject({ status: 'failed', importFailed: true });
			expect(row.errorMessage).toMatch(/^No audio files found/);
			await expectNoRecovery(dir, []);
		});

		it('starts nothing for an album that the client reports as failed', async () => {
			const selectTargets = vi.spyOn(
				getDownloadMonitor() as unknown as { selectResearchTargets(): Promise<unknown> },
				'selectResearchTargets'
			);
			const { id, dir } = await insertAlbumDownload({ status: 'downloading', progress: '0.5' });
			Object.assign(reported[0], { status: 'error', errorMessage: 'Aborted' });

			expect(await poll(id)).toMatchObject({ status: 'failed', errorMessage: 'Aborted' });

			expect(await selectTargets.mock.results[0].value).toEqual({
				blockedBy: 'the download names no episodes'
			});
			// Every download the client fails is blocklisted like this.
			await expectNoRecovery(dir, ['download_failed']);
		});

		it('does not judge an album that is handed to the video importer', async () => {
			const { id, dir } = await insertAlbumDownload();

			await importService.processImport(id);

			expect(await getRow(id)).toMatchObject({
				status: 'failed',
				importFailed: false,
				errorMessage: 'No linked movie or series'
			});
			await expectNoRecovery(dir, []);
		});

		it.each([
			['a padded text', { 'padded.txt': 700 }],
			['a program', { 'setup.exe': 700 }]
		])('does not judge or remove an album that is %s', async (_name, files) => {
			const importAlbum = vi.spyOn(musicImportService, 'importFromQueue');
			const { id, dir } = await insertAlbumDownload({}, files as Record<string, number>);

			await poll(id);
			await Promise.allSettled(importAlbum.mock.results.map((result) => result.value));
			await importService.processImport(id);

			expect((await getRow(id)).errorMessage).not.toContain('Release fault');
			await expectNoRecovery(dir, []);
		});
	});

	describe('a release that delivered none of the wanted episodes (#653)', () => {
		async function importWrongEpisode() {
			const { seriesId, episodeIds } = await insertShow([1, 2]);
			const { id } = await insertFinishedDownload({
				files: { 'Example.Show.S01E01.1080p.WEB-DL-GROUP.mkv': 70 },
				row: { seriesId, episodeIds: [episodeIds[1]], seasonNumber: 1, title: EPISODE_RELEASE }
			});
			const row = await poll(id);
			const [history] = await testDb.db.select().from(downloadHistory);
			return { row, history, wanted: episodeIds[1] };
		}

		it('searches for the wanted episodes again and leaves the job alone', async () => {
			const { row, history, wanted } = await importWrongEpisode();

			expect(row.status).toBe('imported');
			expect(removeDownload).not.toHaveBeenCalled();
			expect(searchBulkEpisodes).toHaveBeenCalledExactlyOnceWith([wanted], undefined, {
				searchSource: 'automatic',
				requireMonitored: true
			});
			expect(history.statusReason).toMatch(/, searching for another release$/);
		});

		it('does not search when recovery is off', async () => {
			testDb.db.delete(monitoringSettings).run();
			const { row, history } = await importWrongEpisode();

			expect(row.status).toBe('imported');
			expect(searchBulkEpisodes).not.toHaveBeenCalled();
			expect(history.statusReason).toMatch(/automatic searches will skip this release$/);
		});
	});
});
