/**
 * A download without an active acquisition record (it failed once, it is from
 * before the records, or it was linked again) is not imported over a file that
 * the library got since the grab.
 *
 * Real: the poll, the download client manager, the qBittorrent client, the
 * acquisition service, the import service and the retry routes, an in-memory
 * database and temporary folders. Faked: qBittorrent's HTTP answers, the media
 * probe, the search and the notification publisher.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { access, mkdir, mkdtemp, rename, rm, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { createTestDb, destroyTestDb, clearTestDb } from '../../../../test/db-helper';
import {
	acquisitionIntents,
	blocklist,
	downloadClients,
	downloadHistory,
	downloadQueue,
	episodeFiles,
	episodes,
	importFailures,
	languageProfiles,
	languageSettings,
	movieFiles,
	movies,
	rootFolders,
	seasons,
	series,
	settings,
	unmatchedFiles
} from '#lib/server/db/schema.js';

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

const publishDownloadFailed = vi.fn();
vi.mock('#lib/server/notifications/core/app-events.js', async (importOriginal) => ({
	...(await importOriginal<typeof import('#lib/server/notifications/core/app-events.js')>()),
	publishDownloadFailed: (...args: unknown[]) => publishDownloadFailed(...args)
}));

const extractMediaInfo = vi.fn();
vi.mock('#lib/server/library/media-info.js', async (importOriginal) => ({
	...(await importOriginal<typeof import('#lib/server/library/media-info.js')>()),
	mediaInfoService: { extractMediaInfo }
}));

/** What the next transfer into the library does instead: a copy that breaks. */
const brokenCopy = vi.fn();
vi.mock('../import/FileTransfer', async (importOriginal) => {
	const actual = await importOriginal<typeof import('../import/FileTransfer')>();
	return {
		...actual,
		transferFileWithMode: async (...args: Parameters<typeof actual.transferFileWithMode>) =>
			brokenCopy.getMockImplementation()
				? brokenCopy(...args)
				: actual.transferFileWithMode(...args)
	};
});

vi.mock('#lib/server/tmdb.js', async (importOriginal) => {
	const actual = await importOriginal<typeof import('#lib/server/tmdb.js')>();
	return {
		...actual,
		tmdb: {
			...actual.tmdb,
			getMovie: async (id: number) => ({ id, title: 'Example Movie', release_date: '2024-01-01' }),
			getMovieExternalIds: async () => ({ imdb_id: null, tvdb_id: null })
		}
	};
});

// A failed automatic download searches for another release.
vi.mock('#lib/server/library/searchOnAdd/index.js', () => ({
	searchOnAdd: {
		searchForMovie: vi.fn().mockResolvedValue({ success: false }),
		searchBulkEpisodes: vi.fn().mockResolvedValue({ results: [], summary: { grabbed: 0 } })
	}
}));

const { getDownloadMonitor } = await import('./DownloadMonitorService');
const { importService } = await import('../import');
const { acquisitionService } = await import('#lib/server/acquisition/AcquisitionService.js');
const { ImportWorker } = await import('#lib/server/workers/ImportWorker.js');
const { ManualImportService } = await import('#lib/server/library/manual-import-service.js');
const { namingSettingsService } =
	await import('#lib/server/library/naming/NamingSettingsService.js');
const { diskScanService } = await import('#lib/server/library/disk-scan.js');
const { mediaMatcherService } = await import('#lib/server/library/media-matcher.js');
const { invalidateFileManagementCache } = await import('#lib/server/settings/file-management.js');
const { probeLibraryFile } = await import('#lib/server/library/probe-library-file.js');
const { RenamePreviewService } = await import('#lib/server/library/naming/RenamePreviewService.js');
const { POST: retryFromQueue } = await import('../../../../routes/api/queue/[id]/retry/+server.js');
const { POST: retryFromReports } =
	await import('../../../../routes/api/reports/import-failures/[id]/retry/+server.js');

const MB = 1024 * 1024;
const DAY = 24 * 60 * 60_000;
const daysAgo = (days: number) => new Date(Date.now() - days * DAY).toISOString();
const HELD =
	'Not imported: this download no longer holds the place for its title, and the library got a' +
	' newer file since it was grabbed. "Retry import" tries it again and can replace that file';
const CLIENT_ERROR = 'Download client reported an error';

let baseDir: string;
let clientId: string;
let torrents: Record<string, unknown>[] = [];
let clientCalls: string[] = [];

const exists = (path: string) =>
	access(path).then(
		() => true,
		() => false
	);

/** A sparse file: the size counts, the content does not. */
async function writeSized(path: string, sizeMb: number) {
	await mkdir(dirname(path), { recursive: true });
	await writeFile(path, 'x');
	await truncate(path, sizeMb * MB);
}

/** qBittorrent's web API, as far as the client asks. */
function fakeQBittorrent(input: unknown): Response {
	const url = new URL(String(input));
	clientCalls.push(url.pathname);
	if (url.pathname === '/api/v2/auth/login') {
		return new Response('Ok.', { headers: { 'set-cookie': 'SID=abc; path=/' } });
	}
	if (url.pathname === '/api/v2/app/preferences') {
		return Response.json({ save_path: join(baseDir, 'complete') });
	}
	if (url.pathname === '/api/v2/torrents/files') {
		const torrent = torrents.find((t) => t.hash === url.searchParams.get('hash'));
		return Response.json([{ index: 0, name: `${torrent?.name}.mkv`, size: torrent?.size }]);
	}
	if (url.pathname === '/api/v2/torrents/info') {
		const hashes = url.searchParams.get('hashes');
		return Response.json(torrents.filter((t) => !hashes || t.hash === hashes));
	}
	return new Response('Ok.');
}

beforeEach(async () => {
	clearTestDb(testDb);
	for (const table of [
		acquisitionIntents,
		unmatchedFiles,
		blocklist,
		downloadHistory,
		importFailures,
		languageSettings,
		languageProfiles,
		settings
	]) {
		testDb.db.delete(table).run();
	}
	invalidateFileManagementCache();
	vi.clearAllMocks();
	brokenCopy.mockReset();
	extractMediaInfo.mockResolvedValue({ videoCodec: 'hevc', width: 1920, height: 1080 });
	vi.stubGlobal('fetch', async (input: unknown) => fakeQBittorrent(input));
	torrents = [];
	clientCalls = [];
	baseDir = await mkdtemp(join(tmpdir(), 'cinephage-revived-'));
	// A new id per test: the manager caches a client instance per id.
	clientId = randomUUID();
	await testDb.db.insert(downloadClients).values({
		id: clientId,
		name: 'qbit',
		implementation: 'qbittorrent',
		enabled: true,
		host: 'localhost',
		port: 8080,
		useSsl: false,
		downloadPathLocal: join(baseDir, 'complete'),
		movieCategory: 'movies',
		tvCategory: 'tv'
	});
	await testDb.db.insert(rootFolders).values([
		{ id: 'rf-movies', name: 'Movies', path: join(baseDir, 'movies'), mediaType: 'movie' },
		{ id: 'rf-tv', name: 'TV', path: join(baseDir, 'tv'), mediaType: 'tv' }
	]);
});

afterEach(async () => {
	vi.unstubAllGlobals();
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
		rootFolderId: 'rf-movies',
		monitored: true,
		hasFile: false,
		...values
	});
	return id;
}

async function giveMovieFile(
	movieId: string,
	dateAdded: string,
	values: Partial<typeof movieFiles.$inferInsert> = {}
) {
	const id = randomUUID();
	const relativePath = values.relativePath ?? 'Example.Movie.2024.2160p.BluRay-BEST.mkv';
	const path = join(baseDir, 'movies', 'Example Movie (2024)', relativePath);
	await writeSized(path, 200);
	await testDb.db.insert(movieFiles).values({
		id,
		movieId,
		relativePath,
		size: 200 * MB,
		dateAdded,
		quality: { resolution: '2160p' },
		...values
	});
	return { id, path };
}

async function insertShow(episodeCount: number) {
	const seriesId = randomUUID();
	await testDb.db.insert(series).values({
		id: seriesId,
		tmdbId: Math.floor(Math.random() * 1e6),
		title: 'Example Show',
		path: 'Example Show',
		rootFolderId: 'rf-tv',
		monitored: true
	});
	const seasonId = randomUUID();
	await testDb.db
		.insert(seasons)
		.values({ id: seasonId, seriesId, seasonNumber: 1, monitored: true });
	const episodeIds: string[] = [];
	for (let episodeNumber = 1; episodeNumber <= episodeCount; episodeNumber++) {
		const id = randomUUID();
		episodeIds.push(id);
		await testDb.db
			.insert(episodes)
			.values({ id, seriesId, seasonId, seasonNumber: 1, episodeNumber, monitored: true });
	}
	return { seriesId, episodeIds };
}

async function giveEpisodeFile(
	seriesId: string,
	episodeId: string,
	dateAdded: string,
	values: Partial<typeof episodeFiles.$inferInsert> = {}
) {
	const id = randomUUID();
	const relativePath = values.relativePath ?? 'Season 01/Example.Show.S01E01.2160p.BluRay-BEST.mkv';
	const path = join(baseDir, 'tv', 'Example Show', relativePath);
	await writeSized(path, 100);
	await testDb.db.insert(episodeFiles).values({
		id,
		seriesId,
		seasonNumber: 1,
		episodeIds: [episodeId],
		relativePath,
		size: 100 * MB,
		dateAdded,
		...values
	});
	return { id, path };
}

/**
 * A queue row grabbed ten days ago, with its acquisition record as a grab makes
 * it, whose torrent the client has. `state` is the client's.
 */
async function insertDownload(
	row: Partial<typeof downloadQueue.$inferInsert>,
	files = ['Example.Movie.2024.720p.WEB-DL-SMALL.mkv'],
	{ sizeMb = 80, record = true } = {}
) {
	const id = randomUUID();
	const hash = id.replace(/-/g, '').padEnd(40, '0');
	const title = row.title ?? files[0].replace(/\.mkv$/, '');
	const folder = join(baseDir, 'complete', title);
	for (const name of files) await writeSized(join(folder, name), sizeMb);
	await testDb.db.insert(downloadQueue).values({
		id,
		downloadClientId: clientId,
		downloadId: hash,
		infoHash: hash,
		title,
		protocol: 'torrent',
		status: 'downloading',
		progress: '1',
		outputPath: folder,
		clientDownloadPath: folder,
		addedAt: daysAgo(10),
		isAutomatic: true,
		...row
	});
	if (record) {
		const result = acquisitionService.createIntent({
			mediaType: row.seriesId ? 'tv' : 'movie',
			movieId: row.movieId ?? undefined,
			seriesId: row.seriesId ?? undefined,
			episodeIds: row.episodeIds ?? undefined,
			qualitySlot: row.seriesId ? 'episodes' : 'single',
			protocol: 'torrent',
			identity: { kind: 'info_hash', value: hash },
			releaseTitle: title,
			source: 'automatic'
		});
		if (!result.ok) throw new Error('slot taken');
		acquisitionService.attachQueueId(result.intentId, id);
	}
	torrents.push(
		torrentOf(hash, title, folder, files.length * sizeMb * MB, row.seriesId ? 'tv' : 'movies')
	);
	return { id, hash, folder };
}

/** A torrent as qBittorrent lists it, finished and seeding. */
function torrentOf(hash: string, name: string, folder: string, size: number, category: string) {
	return {
		hash,
		name,
		state: 'stalledUP',
		progress: 1,
		size,
		dlspeed: 0,
		upspeed: 0,
		eta: 0,
		save_path: join(baseDir, 'complete'),
		content_path: folder,
		category,
		ratio: 0,
		added_on: 0,
		completion_on: 1,
		seeding_time: 0
	};
}

/** The client reports an error once; the download is complete again after it. */
async function failOnce(...downloads: { hash: string }[]) {
	const these = torrents.filter((t) => downloads.some((download) => download.hash === t.hash));
	const others = torrents.filter((t) => !these.includes(t));
	for (const torrent of these) torrent.state = 'error';
	// The others are not polled: the client does not list them yet.
	const rest = await testDb.db.select().from(downloadQueue);
	torrents = these;
	await poll();
	for (const torrent of these) torrent.state = 'stalledUP';
	torrents = [...these, ...others];
	for (const row of rest.filter((r) => others.some((t) => t.hash === r.downloadId))) {
		await testDb.db.update(downloadQueue).set(row).where(eq(downloadQueue.id, row.id));
	}
}

/** A download that failed and that the client has complete again. */
async function insertFailedDownload(
	row: Partial<typeof downloadQueue.$inferInsert>,
	files?: string[],
	options?: { sizeMb?: number; record?: boolean }
) {
	const download = await insertDownload(row, files, options);
	await failOnce(download);
	return download;
}

const recordsOf = async (queueId: string) =>
	(
		await testDb.db.select().from(acquisitionIntents).where(eq(acquisitionIntents.queueId, queueId))
	).map((record) => record.status);

/** Another grab that holds the movie's place. */
function takeSlot(movieId: string) {
	const result = acquisitionService.createIntent({
		mediaType: 'movie',
		movieId,
		qualitySlot: 'single',
		protocol: 'torrent',
		releaseTitle: 'Example.Movie.2024.1080p.WEB-DL-OTHER',
		source: 'manual'
	});
	expect(result.ok).toBe(true);
}

async function getRow(id: string) {
	const [row] = await testDb.db.select().from(downloadQueue).where(eq(downloadQueue.id, id));
	return row;
}

/** Wait until the importer has nothing left to do. */
async function importsDone() {
	const state = importService as unknown as { isProcessing: boolean; processingQueue: string[] };
	await new Promise((resolve) => setImmediate(resolve));
	await vi.waitFor(() => {
		expect(state.isProcessing).toBe(false);
		expect(state.processingQueue).toHaveLength(0);
	});
}

/** The monitor's poll. A row that had failed is imported by the second one. */
async function poll(times = 1) {
	const monitor = getDownloadMonitor() as unknown as { pollClients(): Promise<void> };
	for (let i = 0; i < times; i++) {
		await monitor.pollClients();
		await importsDone();
	}
}

const movieFileRows = () => testDb.db.select().from(movieFiles);
const historyReasons = async () =>
	(await testDb.db.select().from(downloadHistory)).map((entry) => [
		entry.status,
		entry.statusReason
	]);

const admin = { user: { id: 'admin', role: 'admin' } };

const queueRetry = async (id: string) => {
	const response = await retryFromQueue({ params: { id }, locals: admin } as never);
	await importsDone();
	return { status: response.status, body: await response.json() };
};

const reportsRetry = async () => {
	const [report] = await testDb.db
		.select()
		.from(importFailures)
		.where(eq(importFailures.reason, 'newer_library_file'));
	const response = await retryFromReports({ params: { id: report.id }, locals: admin } as never);
	await importsDone();
	return { status: response.status, body: await response.json() };
};

/** A held movie row: a newer 2160p file and a 720p download that had failed. */
async function heldMovie() {
	const movieId = await insertMovie();
	const better = await giveMovieFile(movieId, daysAgo(5));
	const download = await insertFailedDownload({ movieId });
	await poll(2);
	expect(await getRow(download.id)).toMatchObject({ status: 'failed', errorMessage: HELD });
	return { movieId, better, ...download };
}

describe('a download that had failed and is complete after all', () => {
	it('is held back when the movie got a file since the grab, and stays so', async () => {
		const movieId = await insertMovie();
		const better = await giveMovieFile(movieId, daysAgo(5));
		const log = vi.spyOn(ImportWorker.prototype, 'log');
		const { id, folder } = await insertFailedDownload({ movieId });
		expect(await recordsOf(id)).toEqual(['failed']);
		expect(await historyReasons()).toEqual([['failed', CLIENT_ERROR]]);

		await poll(2);
		const held = await getRow(id);
		expect(held).toMatchObject({ status: 'failed', importFailed: true, errorMessage: HELD });
		await poll(3);

		expect(await getRow(id)).toEqual(held);
		expect((await movieFileRows()).map((file) => file.id)).toEqual([better.id]);
		expect(await exists(better.path)).toBe(true);
		expect(await exists(folder)).toBe(true);
		expect(await historyReasons()).toEqual([['failed', HELD]]);
		// The client's error and the hold, once each.
		expect(publishDownloadFailed.mock.calls.map(([event]) => event.error)).toEqual([
			CLIENT_ERROR,
			HELD
		]);
		const reports = await testDb.db.select().from(importFailures);
		expect(reports.map((report) => [report.reason, report.attemptCount])).toEqual([
			['newer_library_file', 1]
		]);
		// Only the entry of the client's error.
		expect(await testDb.db.select().from(blocklist)).toHaveLength(1);
		const [movie] = await testDb.db.select().from(movies).where(eq(movies.id, movieId));
		expect(movie.consecutiveFailureCount).toBe(1);
		expect(clientCalls).not.toContain('/api/v2/torrents/delete');
		expect(
			log.mock.calls
				.filter(([, message]) => /^(Import|Worker) (failed|refused):/.test(message))
				.map(([level]) => level)
		).not.toContain('error');
		log.mockRestore();

		Object.assign(torrents[0], { state: 'stoppedUP', ratio: 2, ratio_limit: 1 });
		await getDownloadMonitor().cleanupOrphanedDownloads();
		expect(clientCalls).not.toContain('/api/v2/torrents/delete');
	});

	it('is imported when the movie has no file', async () => {
		const movieId = await insertMovie();
		const { id } = await insertFailedDownload({ movieId });

		await poll(2);

		expect((await getRow(id)).status).toBe('seeding-imported');
		expect(await movieFileRows()).toHaveLength(1);
	});

	it('replaces a file that was there when it was grabbed, as before', async () => {
		const movieId = await insertMovie();
		const old = await giveMovieFile(movieId, daysAgo(20));
		const { id } = await insertFailedDownload({ movieId });

		await poll(2);

		expect((await getRow(id)).status).toBe('seeding-imported');
		const files = await movieFileRows();
		expect(files).toHaveLength(1);
		expect(files[0].id).not.toBe(old.id);
		expect(await exists(old.path)).toBe(false);
	});

	it('is held back when it failed before the importer knew this rule', async () => {
		const movieId = await insertMovie();
		const better = await giveMovieFile(movieId, daysAgo(5));
		const { id } = await insertDownload({
			movieId,
			status: 'failed',
			errorMessage: 'Download removed from client unexpectedly (recovery exhausted)'
		});
		// What the start of the monitor does for a failed row with a record.
		expect(acquisitionService.reconcileStaleIntents()).toBe(1);

		await poll(2);

		expect(await getRow(id)).toMatchObject({ status: 'failed', errorMessage: HELD });
		expect(await exists(better.path)).toBe(true);
	});

	it('is held back after its record failed once and another one is gone', async () => {
		const movieId = await insertMovie();
		await giveMovieFile(movieId, daysAgo(5));
		const { id } = await insertFailedDownload({ movieId });
		const rearm = await acquisitionService.rearmForQueueId(id);
		expect(rearm.ok).toBe(true);
		acquisitionService.failByQueueId(id, 'failed again');

		await poll(2);

		expect(await recordsOf(id)).toEqual(['failed', 'failed']);
		expect(await getRow(id)).toMatchObject({ errorMessage: HELD });
	});

	it('is imported while its record is active again', async () => {
		const movieId = await insertMovie();
		await giveMovieFile(movieId, daysAgo(5));
		const { id } = await insertFailedDownload({ movieId });
		await acquisitionService.rearmForQueueId(id);

		await poll(2);

		expect((await getRow(id)).status).toBe('seeding-imported');
	});

	// Rows from before v0.18.0 have no record at all.
	it.each([
		['held back', 'a newer file', 5],
		['imported', 'an older file', 20]
	])('is %s when the row has no record and the movie has %s', async (outcome, _file, days) => {
		const movieId = await insertMovie();
		const old = await giveMovieFile(movieId, daysAgo(days));
		const { id } = await insertDownload({ movieId, status: 'failed' }, undefined, {
			record: false
		});

		await poll(2);

		expect(await recordsOf(id)).toEqual([]);
		expect((await getRow(id)).status).toBe(outcome === 'imported' ? 'seeding-imported' : 'failed');
		expect(await exists(old.path)).toBe(outcome !== 'imported');
	});

	it.each([
		['held back', 'a newer file', 5],
		['imported', 'an older file', 20]
	])('is %s after "Re-link Orphans" when the movie has %s', async (outcome, _file, days) => {
		const movieId = await insertMovie();
		const old = await giveMovieFile(movieId, daysAgo(days));
		await insertFailedDownload({ movieId });
		await getDownloadMonitor().clearFailedItems();

		const { relinked } = await getDownloadMonitor().relinkOrphanedDownloads();
		await poll(2);

		expect(relinked).toHaveLength(1);
		const [row] = await testDb.db.select().from(downloadQueue);
		expect(row.status).toBe(outcome === 'imported' ? 'seeding-imported' : 'failed');
		expect(await exists(old.path)).toBe(outcome !== 'imported');
	});

	/** A download the client has and no row tracks, linked on the Unmatched tab. */
	async function enroll(movieId: string) {
		const [movie] = await testDb.db.select().from(movies).where(eq(movies.id, movieId));
		const title = 'Example.Movie.2024.720p.WEB-DL-SMALL';
		const folder = join(baseDir, 'complete', title);
		await writeSized(join(folder, `${title}.mkv`), 80);
		const hash = 'a'.repeat(40);
		torrents.push(torrentOf(hash, title, folder, 80 * MB, 'movies'));
		const result = await getDownloadMonitor().enrollUnmatchedDownloads([
			{ hash, mediaType: 'movie', tmdbId: movie.tmdbId }
		]);
		expect(result.enrolled).toHaveLength(1);
		return result.enrolled[0].queueId;
	}

	it('is imported when it was linked by hand to a movie that had a file then', async () => {
		const movieId = await insertMovie();
		const old = await giveMovieFile(movieId, daysAgo(1));
		const id = await enroll(movieId);

		await poll(2);

		expect(await recordsOf(id)).toEqual([]);
		expect((await getRow(id)).status).toBe('seeding-imported');
		expect(await exists(old.path)).toBe(false);
	});

	it('is imported although the movie got a file after it was linked by hand', async () => {
		const movieId = await insertMovie();
		const id = await enroll(movieId);
		const newer = await giveMovieFile(movieId, new Date(Date.now() + 1000).toISOString());

		await poll(2);

		expect((await getRow(id)).status).toBe('seeding-imported');
		expect(await exists(newer.path)).toBe(false);
	});

	it('imports two downloads of a movie that were linked together, one after the other', async () => {
		const movieId = await insertMovie();
		const [movie] = await testDb.db.select().from(movies).where(eq(movies.id, movieId));
		const pairs = [];
		for (const [index, name] of ['720p.WEB-DL-SMALL', '2160p.BluRay-BEST'].entries()) {
			const title = `Example.Movie.2024.${name}`;
			const folder = join(baseDir, 'complete', title);
			const sizeMb = 80 + index * 40;
			await writeSized(join(folder, `${title}.mkv`), sizeMb);
			const hash = String(index + 1).repeat(40);
			torrents.push(torrentOf(hash, title, folder, sizeMb * MB, 'movies'));
			pairs.push({ hash, mediaType: 'movie' as const, tmdbId: movie.tmdbId });
		}
		await getDownloadMonitor().enrollUnmatchedDownloads(pairs);

		await poll(3);

		const rows = await testDb.db.select().from(downloadQueue);
		expect(rows.map((row) => row.status)).toEqual(['seeding-imported', 'seeding-imported']);
		expect((await movieFileRows()).map((file) => file.sceneName)).toEqual([
			'Example.Movie.2024.2160p.BluRay-BEST'
		]);
	});

	it('is held back when one of the files it would replace is newer', async () => {
		const movieId = await insertMovie();
		const older = await giveMovieFile(movieId, daysAgo(20), {
			relativePath: 'Example.Movie.2024.480p.DVDRip-OLD.mkv'
		});
		const newer = await giveMovieFile(movieId, daysAgo(5));
		const { id } = await insertFailedDownload({ movieId });

		await poll(2);

		expect(await getRow(id)).toMatchObject({ status: 'failed', errorMessage: HELD });
		expect(await exists(older.path)).toBe(true);
		expect(await exists(newer.path)).toBe(true);
	});

	it('leaves the history of another grab of the same title as it is', async () => {
		const movieId = await insertMovie();
		await giveMovieFile(movieId, daysAgo(5));
		await testDb.db.insert(downloadHistory).values({
			title: 'Example.Movie.2024.720p.WEB-DL-SMALL',
			status: 'failed',
			statusReason: 'An earlier grab failed',
			grabbedAt: daysAgo(40),
			createdAt: daysAgo(40)
		});
		await insertFailedDownload({ movieId });

		await poll(2);

		expect((await historyReasons()).map(([, reason]) => reason).sort()).toEqual(
			['An earlier grab failed', HELD].sort()
		);
	});

	it('is not held back by a stream placeholder written after the grab', async () => {
		const movieId = await insertMovie();
		await giveMovieFile(movieId, daysAgo(5), {
			relativePath: 'Example Movie (2024).strm',
			isPlaceholder: true
		});
		const { id } = await insertFailedDownload({ movieId });

		await poll(2);

		expect((await getRow(id)).status).toBe('seeding-imported');
	});

	it('is not held back by a newer file of another quality slot', async () => {
		const movieId = await insertMovie({ desiredQualities: ['2160p', '720p'] });
		const other = await giveMovieFile(movieId, daysAgo(5));
		const { id } = await insertFailedDownload({ movieId });

		await poll(2);

		expect((await getRow(id)).status).toBe('seeding-imported');
		expect(await exists(other.path)).toBe(true);
		expect(await movieFileRows()).toHaveLength(2);
	});

	it('is not held back by the file it put there on an earlier try', async () => {
		const movieId = await insertMovie();
		const { id, hash } = await insertFailedDownload({ movieId });
		await giveMovieFile(movieId, daysAgo(5), { infoHash: hash });

		await poll(2);

		expect((await getRow(id)).status).toBe('seeding-imported');
	});

	it('is the only one of two downloads of a movie that is imported', async () => {
		const movieId = await insertMovie();
		const first = await insertFailedDownload({ movieId });
		const second = await insertFailedDownload(
			{ movieId },
			['Example.Movie.2024.480p.DVDRip-TINY.mkv'],
			{ sizeMb: 60 }
		);

		await poll(3);

		expect((await getRow(first.id)).status).toBe('seeding-imported');
		expect(await getRow(second.id)).toMatchObject({ status: 'failed', errorMessage: HELD });
		const files = await movieFileRows();
		expect(files.map((file) => file.sceneName)).toEqual(['Example.Movie.2024.720p.WEB-DL-SMALL']);
	});

	it('is held back when a usenet folder is found and the client has no job', async () => {
		const movieId = await insertMovie();
		const better = await giveMovieFile(movieId, daysAgo(5));
		const { id } = await insertFailedDownload({ movieId, protocol: 'usenet' });
		torrents = [];

		await poll(2);

		expect(await getRow(id)).toMatchObject({ status: 'failed', errorMessage: HELD });
		expect(await exists(better.path)).toBe(true);
		// The entry of the client's error is still there, with the new reason.
		expect(await historyReasons()).toEqual([['failed', HELD]]);
	});

	it('imports a usenet folder found that way when there is no newer file', async () => {
		const movieId = await insertMovie();
		const { id } = await insertFailedDownload({ movieId, protocol: 'usenet' });
		torrents = [];

		await poll(2);

		// A finished usenet row leaves the queue.
		expect(await getRow(id)).toBeUndefined();
		expect(await movieFileRows()).toHaveLength(1);
	});

	// Its place stays reserved while it is awaiting, so no grab can fill it.
	it('is not what a download is that the client only lost for a while', async () => {
		const movieId = await insertMovie();
		const better = await giveMovieFile(movieId, daysAgo(5));
		const { id, folder } = await insertDownload({ movieId, completedAt: null });
		const listed = torrents;
		torrents = [];
		// Files that are still there would be recovered without the client.
		await rename(folder, `${folder}.away`);
		await poll();
		expect((await getRow(id)).status).toBe('awaiting');
		await rename(`${folder}.away`, folder);
		torrents = listed;

		await poll(2);

		expect(await recordsOf(id)).toEqual(['completed']);
		expect((await getRow(id)).status).toBe('seeding-imported');
		expect(await exists(better.path)).toBe(false);
	});

	it('is not held when it never failed', async () => {
		const movieId = await insertMovie();
		await giveMovieFile(movieId, daysAgo(5));
		const { id } = await insertDownload({ movieId });

		await poll(1);

		expect((await getRow(id)).status).toBe('seeding-imported');
	});

	it('is imported when the file was renamed and probed since it arrived', async () => {
		const movieId = await insertMovie();
		// Older than the grab: neither step may make it look new.
		const old = await giveMovieFile(movieId, daysAgo(20));

		const renamed = await new RenamePreviewService().executeRenames([old.id], 'movie');
		expect(renamed.succeeded).toBe(1);
		expect((await probeLibraryFile('movie', old.id)).mediaInfo).not.toBeNull();
		const [file] = await movieFileRows();
		expect(file.relativePath).not.toBe('Example.Movie.2024.2160p.BluRay-BEST.mkv');
		expect(file.mediaInfo).not.toBeNull();

		const { id } = await insertFailedDownload({ movieId });
		await poll(2);

		expect((await getRow(id)).status).toBe('seeding-imported');
	});
});

describe('a retry by a person', () => {
	it.each([
		['"Retry Import" in the queue', (id: string) => queueRetry(id)],
		['"Retry import" in the reports', () => reportsRetry()]
	])('imports a held row with %s', async (_name, retry) => {
		const { id, better } = await heldMovie();

		const response = await retry(id);

		expect(response.body).toMatchObject({ success: true });
		expect((await getRow(id)).status).toBe('seeding-imported');
		expect(await exists(better.path)).toBe(false);
		expect(await movieFileRows()).toHaveLength(1);
		expect(await recordsOf(id)).toEqual(['failed', 'completed']);
	});

	it.each([
		['queue', (id: string) => queueRetry(id)],
		['reports', () => reportsRetry()]
	])('from the %s changes nothing while another download holds the place', async (_name, retry) => {
		const { movieId, id, better } = await heldMovie();
		takeSlot(movieId);
		const held = await getRow(id);

		const response = await retry(id);

		expect(response.status).toBe(409);
		expect(response.body.error).toContain('Example.Movie.2024.1080p.WEB-DL-OTHER');
		expect(await getRow(id)).toEqual(held);
		expect(await exists(better.path)).toBe(true);
		const [report] = await testDb.db.select().from(importFailures);
		expect(report.status).toBe('failed');
	});

	it('of a row that was not held is not refused while the place is taken', async () => {
		const movieId = await insertMovie();
		const { id } = await insertDownload({ movieId, status: 'completed' });
		await getDownloadMonitor().markFailed(id, 'Failed to transfer file: disk full', {
			terminalImport: true
		});
		takeSlot(movieId);

		const response = await queueRetry(id);

		expect(response).toMatchObject({ status: 200, body: { retryMode: 'import' } });
		expect((await getRow(id)).status).toBe('seeding-imported');
		expect(await recordsOf(id)).toEqual(['failed']);
	});

	it('imports a row that was held on its last import attempt', async () => {
		const { id, better } = await heldMovie();
		await testDb.db
			.update(downloadQueue)
			.set({ importAttempts: 10 })
			.where(eq(downloadQueue.id, id));

		const response = await queueRetry(id);

		expect(response).toMatchObject({ status: 200, body: { retryMode: 'import' } });
		expect((await getRow(id)).status).toBe('seeding-imported');
		expect(await exists(better.path)).toBe(false);
	});

	it('imports a held row from before the records', async () => {
		const movieId = await insertMovie();
		const better = await giveMovieFile(movieId, daysAgo(5));
		const { id } = await insertDownload({ movieId, status: 'failed' }, undefined, {
			record: false
		});
		await poll(2);
		expect(await getRow(id)).toMatchObject({ errorMessage: HELD });

		await queueRetry(id);

		expect((await getRow(id)).status).toBe('seeding-imported');
		expect(await exists(better.path)).toBe(false);
		expect(await recordsOf(id)).toEqual(['completed']);
	});

	it('holds an old series row with an episode list, which a retry imports', async () => {
		const { seriesId, episodeIds } = await insertShow(1);
		const better = await giveEpisodeFile(seriesId, episodeIds[0], daysAgo(5));
		const { id } = await insertDownload(
			{ seriesId, episodeIds, seasonNumber: 1, status: 'failed', title: 'Example.Show.S01' },
			['Example.Show.S01E01.720p.WEB-DL-SMALL.mkv'],
			{ record: false }
		);
		await poll(2);
		expect(await getRow(id)).toMatchObject({ errorMessage: HELD });

		await queueRetry(id);

		expect((await getRow(id)).status).toBe('seeding-imported');
		expect(await exists(better.path)).toBe(false);
	});

	it('does not hold a series row without an episode list', async () => {
		const { seriesId, episodeIds } = await insertShow(1);
		await giveEpisodeFile(seriesId, episodeIds[0], daysAgo(5));
		const { id } = await insertDownload(
			{ seriesId, seasonNumber: 1, status: 'failed', title: 'Example.Show.S01' },
			['Example.Show.S01E01.720p.WEB-DL-SMALL.mkv'],
			{ record: false }
		);

		await poll(2);

		expect((await getRow(id)).status).toBe('seeding-imported');
	});

	it('imports on the first try although the report entries are gone', async () => {
		const { id, better } = await heldMovie();
		await testDb.db.delete(importFailures);

		await queueRetry(id);

		expect((await getRow(id)).status).toBe('seeding-imported');
		expect(await exists(better.path)).toBe(false);
	});

	it('takes the place back when it finds the folder by its name', async () => {
		const movieId = await insertMovie();
		await giveMovieFile(movieId, daysAgo(5));
		const { id } = await insertFailedDownload({ movieId });
		await poll(2);
		// The folder where the client's category puts it, and nothing else to go by.
		// The file is too small to be imported: a sparse one is not recovered, and
		// what counts here is that the place is taken back before the import.
		const title = 'Example.Movie.2024.720p.WEB-DL-SMALL';
		const file = join(baseDir, 'complete', 'movies', title, `${title}.mkv`);
		await mkdir(dirname(file), { recursive: true });
		await writeFile(file, Buffer.alloc(100 * 1024, 1));
		await testDb.db
			.update(downloadQueue)
			.set({ outputPath: null, clientDownloadPath: null, size: null })
			.where(eq(downloadQueue.id, id));
		torrents = [];
		expect(await recordsOf(id)).toEqual(['failed']);

		await queueRetry(id);

		expect((await getRow(id)).outputPath).toBe(dirname(file));
		expect(await recordsOf(id)).toHaveLength(2);
	});

	// Two jobs of one release, as usenet can have them.
	it('is not refused for a row of the same release that was never held', async () => {
		const { movieId } = await heldMovie();
		const { id } = await insertDownload({ movieId, status: 'completed' }, undefined, {
			record: false
		});
		await getDownloadMonitor().markFailed(id, 'Failed to transfer file: disk full', {
			terminalImport: true
		});
		await testDb.db.delete(movieFiles);
		takeSlot(movieId);

		const response = await queueRetry(id);

		expect(response.status).toBe(200);
		expect((await getRow(id)).status).toBe('seeding-imported');
	});

	it('warns once before it replaces a newer file', async () => {
		const movieId = await insertMovie();
		const better = await giveMovieFile(movieId, daysAgo(5));
		const { id } = await insertDownload({ movieId, status: 'completed' });
		await getDownloadMonitor().markFailed(id, 'Failed to transfer file: disk full', {
			terminalImport: true
		});

		await queueRetry(id);

		expect(await getRow(id)).toMatchObject({ status: 'failed', errorMessage: HELD });
		expect(await exists(better.path)).toBe(true);

		await queueRetry(id);

		expect((await getRow(id)).status).toBe('seeding-imported');
		expect(await exists(better.path)).toBe(false);
	});
});

describe('what an earlier try left at the destination', () => {
	/** A download that was grabbed and never failed. */
	const grabbed = (row: Partial<typeof downloadQueue.$inferInsert>, file: string) =>
		insertDownload({ status: 'completed', ...row }, [file]);

	/** The next transfer writes this much of the file and then fails. */
	function breakNextCopy(megabytes: number) {
		brokenCopy.mockImplementationOnce(async (_source: string, destination: string) => {
			await writeSized(destination, megabytes);
			return { success: false, error: 'ENOSPC: no space left on device' };
		});
	}

	it.each([
		['imports', 'half a copy', 40, 'seeding-imported'],
		['imports', 'a whole copy', 80, 'seeding-imported'],
		['holds', 'a file larger than the download', 100, 'failed']
	])('%s an episode with %s at the destination', async (_verb, _name, megabytes, outcome) => {
		const { seriesId, episodeIds } = await insertShow(1);
		const { id } = await grabbed(
			{ seriesId, episodeIds, seasonNumber: 1 },
			'Example.Show.S01E01.720p.WEB-DL-SMALL.mkv'
		);
		breakNextCopy(megabytes);
		await poll(1);
		expect((await getRow(id)).status).not.toBe('seeding-imported');
		expect(await recordsOf(id)).toEqual(['failed']);
		await diskScanService.scanRootFolder('rf-tv');
		const [listed] = await testDb.db.select().from(episodeFiles);
		expect(listed).toMatchObject({ sceneName: null, size: megabytes * MB });

		await poll(2);

		expect((await getRow(id)).status).toBe(outcome);
		const files = await testDb.db.select().from(episodeFiles);
		expect(files.map((file) => [file.id, file.size])).toEqual([
			[listed.id, outcome === 'failed' ? megabytes * MB : 80 * MB]
		]);
	});

	it('does not hold a movie back for the half copy that a scan matched', async () => {
		const movieId = await insertMovie();
		const [movie] = await testDb.db.select().from(movies).where(eq(movies.id, movieId));
		const { id } = await grabbed({ movieId }, 'Example.Movie.2024.720p.WEB-DL-SMALL.mkv');
		breakNextCopy(40);
		await poll(1);
		await diskScanService.scanRootFolder('rf-movies');
		const [unmatched] = await testDb.db.select().from(unmatchedFiles);
		await mediaMatcherService.acceptMatch(unmatched.id, movie.tmdbId, 'movie');
		const [listed] = await movieFileRows();
		expect(listed.sceneName).not.toBeNull();

		await poll(2);

		expect((await getRow(id)).status).toBe('seeding-imported');
		expect((await movieFileRows()).map((file) => file.size)).toEqual([80 * MB]);
	});

	it('imports a whole copy whose database entry failed and that a scan listed', async () => {
		const { seriesId, episodeIds } = await insertShow(1);
		const { id } = await grabbed(
			{ seriesId, episodeIds, seasonNumber: 1 },
			'Example.Show.S01E01.720p.WEB-DL-SMALL.mkv'
		);
		testDb.sqlite.exec(
			`CREATE TRIGGER break_insert BEFORE INSERT ON episode_files
			BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END`
		);
		await poll(1);
		testDb.sqlite.exec('DROP TRIGGER break_insert');
		await diskScanService.scanRootFolder('rf-tv');
		expect(await testDb.db.select().from(episodeFiles)).toHaveLength(1);

		await poll(2);

		expect((await getRow(id)).status).toBe('seeding-imported');
		expect(await testDb.db.select().from(episodeFiles)).toHaveLength(1);
	});

	/** A newer file at exactly the destination, as far as the library knows it. */
	async function giveFileAtDestination(values: Partial<typeof movieFiles.$inferInsert>) {
		const movieId = await insertMovie();
		const download = await insertDownload(
			{ movieId, status: 'failed', importAttempts: 1 },
			undefined,
			{ record: false }
		);
		const file = await giveMovieFile(movieId, daysAgo(5), {
			relativePath: 'Example Movie (2024) [WEB-DL-720p]-DL-SMALL.mkv',
			sceneName: null,
			...values
		});
		return { ...download, file };
	}

	it.each([
		['it is larger than the download', { size: 100 * MB }],
		['an import wrote it', { size: 40 * MB, sceneName: 'Example.Movie.2024.1080p-OTHER' }]
	])('holds for a file at the destination when %s', async (_name, values) => {
		const { id } = await giveFileAtDestination(values);

		await poll(2);

		expect(await getRow(id)).toMatchObject({ status: 'failed', errorMessage: HELD });
	});

	// The import wizard names the file as an import would, and the matcher writes
	// that name as sceneName: it looks like a leftover, but nothing left one.
	it('holds a movie for a file from the import wizard when no import was tried', async () => {
		await namingSettingsService.updateConfig({
			movieFolderFormat: '{CleanTitle} ({Year})',
			movieFileFormat: '{CleanTitle} ({Year})'
		});
		try {
			const movieId = await insertMovie();
			const [movie] = await testDb.db.select().from(movies).where(eq(movies.id, movieId));
			const { id } = await insertFailedDownload({ movieId });
			const own = join(baseDir, 'own', 'Example.Movie.2024.2160p.BluRay-MINE.mkv');
			await writeSized(own, 60);
			await ManualImportService.getInstance().executeImport({
				mediaType: 'movie',
				tmdbId: movie.tmdbId,
				sourcePath: own,
				importTarget: 'new',
				rootFolderId: 'rf-movies'
			});
			const [newer] = await movieFileRows();
			expect(newer).toMatchObject({
				relativePath: 'Example Movie (2024).mkv',
				sceneName: 'Example Movie (2024)'
			});

			await poll(2);

			expect(await getRow(id)).toMatchObject({ status: 'failed', errorMessage: HELD });
			expect((await movieFileRows()).map((file) => file.size)).toEqual([60 * MB]);
		} finally {
			await namingSettingsService.resetToDefaults();
		}
	});

	// The reports set the count back to 0 on a retry; the failed mark stays.
	it.each([
		['has tried an import', { importAttempts: 1 }],
		['gave up on an import', { importAttempts: 0, importFailed: true }]
	])('does not hold for its leftover a row that %s', async (_name, tried) => {
		const movieId = await insertMovie();
		const { id } = await insertDownload(
			{ movieId, status: 'completed', errorMessage: null, ...tried },
			undefined,
			{ record: false }
		);
		await giveMovieFile(movieId, daysAgo(5), {
			relativePath: 'Example Movie (2024) [WEB-DL-720p]-DL-SMALL.mkv',
			sceneName: null,
			size: 40 * MB
		});

		await poll(2);

		expect((await getRow(id)).status).toBe('seeding-imported');
	});

	it('holds for a smaller file without a release name elsewhere', async () => {
		const movieId = await insertMovie();
		await giveMovieFile(movieId, daysAgo(5), { sceneName: null, size: 40 * MB });
		const { id } = await insertFailedDownload({ movieId, importAttempts: 1 });

		await poll(2);

		expect(await getRow(id)).toMatchObject({ status: 'failed', errorMessage: HELD });
	});
});

describe('a season pack that had failed', () => {
	const PACK = [1, 2, 3].map((n) => `Example.Show.S01E0${n}.720p.WEB-DL-SMALL.mkv`);
	const TITLE = 'Example.Show.S01.720p.WEB-DL-SMALL';

	async function insertPack(
		seriesId: string,
		episodeIds: string[],
		files = PACK,
		row: Partial<typeof downloadQueue.$inferInsert> = {}
	) {
		return insertFailedDownload(
			{ seriesId, episodeIds, seasonNumber: 1, title: TITLE, ...row },
			files
		);
	}

	const keptNote = (count: string, name: string) =>
		`${count} files not imported: the library got a newer file for their episodes since` +
		` this download was grabbed: ${name}`;

	it('imports the other episodes and keeps the newer file of one', async () => {
		const { seriesId, episodeIds } = await insertShow(3);
		const better = await giveEpisodeFile(seriesId, episodeIds[0], daysAgo(5));
		const { id, folder } = await insertPack(seriesId, episodeIds);

		await poll(2);

		expect((await getRow(id)).status).toBe('seeding-imported');
		const files = await testDb.db.select().from(episodeFiles);
		expect(files.filter((file) => file.episodeIds?.includes(episodeIds[0]))).toEqual([
			expect.objectContaining({ id: better.id })
		]);
		expect(files.flatMap((file) => file.episodeIds).sort()).toEqual([...episodeIds].sort());
		expect(await exists(better.path)).toBe(true);
		expect(await exists(join(folder, PACK[0]))).toBe(true);
		expect((await historyReasons()).filter(([status]) => status === 'imported')).toEqual([
			['imported', keptNote('1 of 3', PACK[0])]
		]);
	});

	it('keeps the usenet folder that holds a held episode', async () => {
		const { seriesId, episodeIds } = await insertShow(3);
		await giveEpisodeFile(seriesId, episodeIds[0], daysAgo(5));
		const { folder } = await insertPack(seriesId, episodeIds, PACK, { protocol: 'usenet' });
		torrents = [];

		await poll(2);
		// The import does not wait for the clean-up of the download folder.
		await new Promise((resolve) => setTimeout(resolve, 200));

		expect(await testDb.db.select().from(episodeFiles)).toHaveLength(3);
		expect(await exists(join(folder, PACK[1]))).toBe(false);
		expect(await exists(join(folder, PACK[0]))).toBe(true);
	});

	it('is not blocklisted as a bad release for the episode that was held', async () => {
		const { seriesId, episodeIds } = await insertShow(3);
		await giveEpisodeFile(seriesId, episodeIds[0], daysAgo(5));
		const { id } = await insertPack(seriesId, [episodeIds[0]]);

		await poll(2);

		expect((await getRow(id)).status).toBe('seeding-imported');
		const entries = await testDb.db.select().from(blocklist);
		expect(entries.map((entry) => entry.reason)).toEqual(['download_failed']);
	});

	it('is held back when every file it has is for an episode with a newer one', async () => {
		const { seriesId, episodeIds } = await insertShow(1);
		const better = await giveEpisodeFile(seriesId, episodeIds[0], daysAgo(5));
		const { id } = await insertPack(seriesId, episodeIds, [
			PACK[0],
			'Example.Show.S05E09.720p.WEB-DL-SMALL.mkv'
		]);

		await poll(2);
		const held = await getRow(id);
		await poll(2);

		expect(held).toMatchObject({ status: 'failed', importFailed: true, errorMessage: HELD });
		expect(await getRow(id)).toEqual(held);
		expect(await exists(better.path)).toBe(true);
		expect(await historyReasons()).toEqual([['failed', HELD]]);
	});

	it('names the files refused for their audio, which a retry blocklists', async () => {
		await testDb.db.insert(languageProfiles).values({
			id: 'profile',
			name: 'Profile',
			audio: { preferOriginal: false, languages: ['de'], mode: 'prefer' },
			subtitles: [],
			cutoffRank: null,
			minimumScore: 70,
			upgradesAllowed: true
		});
		await testDb.db
			.insert(languageSettings)
			.values({ id: 'singleton', defaultProfileId: 'profile' });
		const audio = (language: string) => ({
			videoCodec: 'hevc',
			width: 1920,
			height: 1080,
			audioLanguages: [language],
			streams: {
				container: 'mkv',
				video: null,
				audio: [{ index: 1, codec: 'ac3', language, default: true, forced: false }],
				subtitle: []
			}
		});
		extractMediaInfo.mockResolvedValue(audio('eng'));
		const { seriesId, episodeIds } = await insertShow(2);
		await giveEpisodeFile(seriesId, episodeIds[0], daysAgo(5));
		const german = await giveEpisodeFile(seriesId, episodeIds[1], daysAgo(20), {
			relativePath: 'Season 01/Example.Show.S01E02.1080p.WEB-DL-GERMAN.mkv',
			mediaInfo: audio('ger') as typeof episodeFiles.$inferInsert.mediaInfo
		});
		// From before the records: no error of the client, so no blocklist entry yet.
		const { id } = await insertDownload(
			{ seriesId, episodeIds, seasonNumber: 1, title: TITLE, status: 'failed' },
			PACK.slice(0, 2),
			{ record: false }
		);

		await poll(2);

		const held = await getRow(id);
		expect(held.status).toBe('failed');
		expect(held.errorMessage).toContain(`${HELD}. Also refused: `);
		expect(held.errorMessage).toContain('German audio');
		const reasons = async () =>
			(await testDb.db.select().from(blocklist)).map((entry) => entry.reason).sort();
		expect(await reasons()).toEqual([]);

		await queueRetry(id);

		expect((await getRow(id)).status).toBe('seeding-imported');
		expect(await exists(german.path)).toBe(true);
		expect(await reasons()).toHaveLength(1);
	});

	it('replaces the files that were there when it was grabbed, as before', async () => {
		const { seriesId, episodeIds } = await insertShow(3);
		const old = await giveEpisodeFile(seriesId, episodeIds[0], daysAgo(20));
		const { id } = await insertPack(seriesId, episodeIds);

		await poll(2);

		expect((await getRow(id)).status).toBe('seeding-imported');
		expect(await exists(old.path)).toBe(false);
		expect(await testDb.db.select().from(episodeFiles)).toHaveLength(3);
	});

	it('does not hold a second file of an episode back for the first', async () => {
		const { seriesId, episodeIds } = await insertShow(1);
		const { id, folder } = await insertFailedDownload(
			{ seriesId, episodeIds, seasonNumber: 1, infoHash: null, title: 'Example.Show.S01' },
			[PACK[0], 'Example.Show.S01E01.720p.PROPER.WEB-DL-SMALL.mkv']
		);
		// Another size, so that it is not taken for the same content.
		await writeSized(join(folder, 'Example.Show.S01E01.720p.PROPER.WEB-DL-SMALL.mkv'), 60);

		await poll(2);

		expect((await getRow(id)).status).toBe('seeding-imported');
		const imported = (await historyReasons()).filter(([status]) => status === 'imported');
		expect(imported).toEqual([['imported', null]]);
	});
});
