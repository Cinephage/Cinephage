/**
 * Where two reactions to a bad release meet: the search after a release that
 * lacks the audio its title claims, and the recovery of a download whose
 * release is at fault. The real pollClient hands the download to the real
 * ImportService, on real folders and an in-memory database. Fakes: the download
 * client, the probe and the search.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync } from 'node:fs';
import { access, mkdir, mkdtemp, rm, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { createTestDb, destroyTestDb, clearTestDb } from '../../../../test/db-helper';
import { asMappedPath } from '../../../../test/path-helper';
import {
	blocklist,
	deadDownloadSearches,
	downloadClients,
	downloadHistory,
	downloadQueue,
	episodeFiles,
	episodes,
	languageProfiles,
	languageSettings,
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

function probed(language: string) {
	return {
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
	};
}

// Every downloaded file has English audio only.
vi.mock('#lib/server/library/media-info.js', async (importOriginal) => ({
	...(await importOriginal<typeof import('#lib/server/library/media-info.js')>()),
	mediaInfoService: { extractMediaInfo: async () => probed('eng') }
}));

const { getDownloadMonitor } = await import('./DownloadMonitorService');
const { acquisitionService } = await import('#lib/server/acquisition/AcquisitionService.js');
const { importService } = await import('../import');

const CLIENT_ID = randomUUID();
const MB = 1024 * 1024;
const GERMAN_MOVIE = 'Example.Movie.2024.German.DL.1080p.WEB-DL-GROUP';
const GERMAN_PACK = 'Example.Show.S01.German.DL.1080p.WEB-DL-GROUP';
const NO_VIDEO = 'Release fault: no video file in the download';
const RETRIED = 'a new search was started';
const RECOVERED = 'searching for another release';

let baseDir: string;

beforeEach(async () => {
	clearTestDb(testDb);
	for (const table of [blocklist, deadDownloadSearches, downloadHistory, monitoringSettings]) {
		testDb.db.delete(table).run();
	}
	vi.clearAllMocks();
	removeDownload.mockResolvedValue(undefined);
	searchForMovie.mockResolvedValue({ success: true, releaseName: 'Other.Release' });
	searchBulkEpisodes.mockResolvedValue({ results: [], summary: { grabbed: 1 } });
	reported = [];
	baseDir = await mkdtemp(join(tmpdir(), 'cinephage-retry-recovery-'));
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
		{ id: 'rf-movies', name: 'Movies', path: join(baseDir, 'library/movies'), mediaType: 'movie' },
		{ id: 'rf-tv', name: 'TV', path: join(baseDir, 'library/tv'), mediaType: 'tv' }
	]);
	await testDb.db
		.insert(languageProfiles)
		.values({
			id: 'profile',
			name: 'Profile',
			audio: { preferOriginal: false, languages: ['de'], mode: 'prefer' },
			subtitles: [],
			cutoffRank: null,
			minimumScore: 70,
			upgradesAllowed: true
		})
		.onConflictDoNothing();
	await testDb.db
		.insert(languageSettings)
		.values({ id: 'singleton', defaultProfileId: 'profile' })
		.onConflictDoUpdate({ target: languageSettings.id, set: { defaultProfileId: 'profile' } });
	await testDb.db
		.insert(monitoringSettings)
		.values({ key: 'import_recovery_enabled', value: 'true' });
});

afterEach(() => rm(baseDir, { recursive: true, force: true }));

afterAll(() => destroyTestDb(testDb));

async function insertMovie() {
	const id = randomUUID();
	await testDb.db.insert(movies).values({
		id,
		tmdbId: 42,
		title: 'Example Movie',
		year: 2024,
		path: 'Example Movie (2024)',
		rootFolderId: 'rf-movies',
		originalLanguage: 'en',
		monitored: true,
		hasFile: false
	});
	return id;
}

/** A monitored season; `german` lists the episodes that have a German file. */
async function insertShow(episodeNumbers: number[], german: number[] = []) {
	const seriesId = randomUUID();
	await testDb.db.insert(series).values({
		id: seriesId,
		tmdbId: 43,
		title: 'Example Show',
		path: 'Example Show',
		rootFolderId: 'rf-tv',
		originalLanguage: 'en',
		monitored: true
	});
	const seasonId = randomUUID();
	await testDb.db
		.insert(seasons)
		.values({ id: seasonId, seriesId, seasonNumber: 1, monitored: true });
	const episodeIds = episodeNumbers.map(() => randomUUID());
	for (const [index, episodeNumber] of episodeNumbers.entries()) {
		const hasFile = german.includes(episodeNumber);
		await testDb.db.insert(episodes).values({
			id: episodeIds[index],
			seriesId,
			seasonId,
			seasonNumber: 1,
			episodeNumber,
			monitored: true,
			hasFile
		});
		if (!hasFile) continue;
		const relativePath = `Season 01/Old E0${episodeNumber}.mkv`;
		await testDb.db.insert(episodeFiles).values({
			seriesId,
			seasonNumber: 1,
			episodeIds: [episodeIds[index]],
			relativePath,
			size: 3,
			mediaInfo: probed('ger') as typeof episodeFiles.$inferInsert.mediaInfo
		});
		const path = join(baseDir, 'library/tv/Example Show', relativePath);
		await mkdir(dirname(path), { recursive: true });
		await writeFile(path, 'old');
	}
	return { seriesId, episodeIds };
}

async function getRow(id: string) {
	const [row] = await testDb.db.select().from(downloadQueue).where(eq(downloadQueue.id, id));
	return row;
}

/**
 * A job the client finished two hours ago with these files (sizes in MB),
 * polled once. Returns once its import and the search that follows are done.
 */
async function finishDownload(
	files: Record<string, number>,
	row: Partial<typeof downloadQueue.$inferInsert> & { title: string },
	clientStatus: DownloadInfo['status'] = 'completed'
) {
	const id = randomUUID();
	const dir = join(baseDir, 'complete', row.seriesId ? 'tv' : 'movies', `${row.title}.${id}`);
	await mkdir(dir, { recursive: true });
	for (const [name, sizeMb] of Object.entries(files)) {
		// Sparse: the size counts, the content does not.
		await writeFile(join(dir, name), 'x');
		await truncate(join(dir, name), sizeMb * MB);
	}
	const size = Object.values(files).reduce((sum, mb) => sum + mb, 0) * MB;
	const finishedAt = new Date(Date.now() - 2 * 3_600_000).toISOString();
	await testDb.db.insert(downloadQueue).values({
		id,
		downloadClientId: CLIENT_ID,
		downloadId: `nzo-${id}`,
		protocol: 'usenet',
		status: clientStatus === 'completed' ? 'completed' : 'downloading',
		progress: '1',
		size,
		outputPath: dir,
		clientDownloadPath: dir,
		addedAt: finishedAt,
		completedAt: finishedAt,
		isAutomatic: true,
		...row
	});
	// The record that a grab makes, and that keeps the row's place.
	const grab = acquisitionService.createIntent({
		mediaType: row.seriesId ? 'tv' : 'movie',
		movieId: row.movieId ?? undefined,
		seriesId: row.seriesId ?? undefined,
		episodeIds: row.episodeIds ?? undefined,
		qualitySlot: row.seriesId ? 'episodes' : 'single',
		protocol: 'usenet',
		releaseTitle: row.title,
		source: 'automatic'
	});
	if (grab.ok) acquisitionService.attachQueueId(grab.intentId, id);
	reported = [
		{
			id: `nzo-${id}`,
			name: row.title,
			hash: `nzo-${id}`,
			progress: 1,
			status: clientStatus,
			errorMessage: clientStatus === 'error' ? 'Aborted' : undefined,
			size,
			downloadSpeed: 0,
			uploadSpeed: 0,
			savePath: dir,
			contentPath: dir,
			canMoveFiles: true,
			canBeRemoved: true
		}
	];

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
	const [history] = await testDb.db
		.select()
		.from(downloadHistory)
		.where(eq(downloadHistory.downloadId, `nzo-${id}`));
	return { row: await getRow(id), reason: history?.statusReason ?? '', dir };
}

/** The keys of the recorded searches, a recovery without the id of its download. */
async function recordedSearches() {
	const rows = await testDb.db.select().from(deadDownloadSearches);
	return rows.map((row) => row.targetKey.replace(/#.*/, '#')).sort();
}

const searchedEpisodes = () => searchBulkEpisodes.mock.calls.map(([ids]) => [...ids].sort());

describe('a language retry and a recovery of the same item', () => {
	const mislabelledMovie = (movieId: string, title = GERMAN_MOVIE) =>
		finishDownload({ 'Example.Movie.2024.mkv': 70 }, { movieId, title });
	const movieWithoutVideo = (movieId: string, title: string) =>
		finishDownload({ 'readme.txt': 1 }, { movieId, title });

	it('recovers an episode that a language retry was just searching for', async () => {
		const { seriesId, episodeIds } = await insertShow([1, 2, 3]);
		// Two of the three episodes arrive, in the wrong language.
		const pack = await finishDownload(
			{ 'Example.Show.S01E01.mkv': 70, 'Example.Show.S01E02.mkv': 70 },
			{ seriesId, episodeIds, seasonNumber: 1, title: GERMAN_PACK }
		);
		expect(pack.reason).toContain(RETRIED);

		const next = await finishDownload(
			{ 'readme.txt': 1 },
			{
				seriesId,
				episodeIds: [episodeIds[2]],
				seasonNumber: 1,
				title: 'Example.Show.S01E03.German.DL.1080p.WEB-DL-OTHER'
			}
		);

		expect(next.row.errorMessage).toContain(RECOVERED);
		expect(searchedEpisodes()).toEqual([[...episodeIds].sort(), [episodeIds[2]]]);
		expect(await recordedSearches()).toEqual(
			[...episodeIds.map((id) => `episode:${id}`), `episode:${episodeIds[2]}#`].sort()
		);
	});

	it('does not recover the download of a language retry when the movie has a file', async () => {
		const movieId = await insertMovie();
		expect((await mislabelledMovie(movieId)).reason).toContain(RETRIED);

		const { row, dir } = await movieWithoutVideo(movieId, 'Bad.Release');

		expect(row.errorMessage).toContain(
			`${NO_VIDEO} - blocklisted, no other release searched: no automatic search for this item`
		);
		expect(searchForMovie).toHaveBeenCalledTimes(1);
		expect(removeDownload).not.toHaveBeenCalled();
		await expect(access(dir)).resolves.toBeUndefined();
	});

	it('allows one language retry on top of three recoveries, and no more', async () => {
		const movieId = await insertMovie();
		for (const n of [1, 2, 3]) {
			const { row } = await movieWithoutVideo(movieId, `Bad.Release.${n}`);
			expect(row.errorMessage).toContain(RECOVERED);
		}

		expect((await mislabelledMovie(movieId)).reason).toContain(RETRIED);
		expect(searchForMovie).toHaveBeenCalledTimes(4);
		expect(await recordedSearches()).toEqual([
			`movie:${movieId}`,
			...Array<string>(3).fill(`movie:${movieId}#`)
		]);

		const second = await mislabelledMovie(movieId, GERMAN_MOVIE.replace('GROUP', 'OTHER'));
		expect(second.reason).toContain('no new search: already searched again in the last 24 hours');
		expect(searchForMovie).toHaveBeenCalledTimes(4);
	});

	it('shares the daily search with a download that the client failed', async () => {
		const movieId = await insertMovie();
		await finishDownload({ 'part.rar': 1 }, { movieId, title: 'Aborted.Release' }, 'error');
		expect(searchForMovie).toHaveBeenCalledTimes(1);

		const { reason } = await mislabelledMovie(movieId);

		expect(reason).toContain('no new search: already searched again in the last 24 hours');
		expect(searchForMovie).toHaveBeenCalledTimes(1);
	});
});

describe('one import, one reaction', () => {
	const entries = async () =>
		(await testDb.db.select().from(blocklist)).map((entry) => entry.reason);

	it('does not recover an upgrade that the audio guard refused', async () => {
		// An honest title: the guard refuses the file, and nothing searches again.
		const { seriesId, episodeIds } = await insertShow([1], [1]);
		const { row, dir } = await finishDownload(
			{ 'Example.Show.S01E01.mkv': 70 },
			{
				seriesId,
				episodeIds,
				seasonNumber: 1,
				title: 'Example.Show.S01E01.1080p.WEB-DL-GROUP'
			}
		);

		expect(row).toMatchObject({ status: 'failed', importFailed: true });
		expect(row.errorMessage).toMatch(/^Not imported: .*existing file with German audio was kept/);
		expect(await entries()).toEqual(['import_failed']);
		expect(searchBulkEpisodes).not.toHaveBeenCalled();
		expect(removeDownload).not.toHaveBeenCalled();
		await expect(access(dir)).resolves.toBeUndefined();
		expect(await recordedSearches()).toEqual([]);
		const [episode] = await testDb.db.select().from(episodes);
		expect(episode).toMatchObject({ hasFile: true, consecutiveFailureCount: 1 });
	});

	it('gives a release at fault one entry and one search, whatever its title claims', async () => {
		const movieId = await insertMovie();
		const { row } = await finishDownload({ 'readme.txt': 1 }, { movieId, title: GERMAN_MOVIE });

		expect(row.errorMessage).toContain(`${NO_VIDEO} - blocklisted`);
		expect(row.errorMessage).not.toContain('Release title claims');
		expect(await entries()).toEqual(['import_failed']);
		expect(searchForMovie).toHaveBeenCalledTimes(1);
		expect(await recordedSearches()).toEqual([`movie:${movieId}#`]);
	});

	it('gives a disproved language claim one entry and one search', async () => {
		const movieId = await insertMovie();
		const { reason } = await finishDownload(
			{ 'Example.Movie.2024.mkv': 70 },
			{ movieId, title: GERMAN_MOVIE }
		);

		expect(reason).toContain(RETRIED);
		expect(reason).not.toContain(RECOVERED);
		expect(await entries()).toEqual(['bad_release']);
		expect(searchForMovie).toHaveBeenCalledTimes(1);
		expect(await recordedSearches()).toEqual([`movie:${movieId}`]);
	});

	it.each([
		['a release at fault', { 'readme.txt': 1 }, 'Release fault'],
		['a refused upgrade', { 'Example.Show.S01E01.mkv': 70 }, 'was kept']
	])('counts %s towards the same failure cap', async (_name, files, message) => {
		const { seriesId, episodeIds } = await insertShow([1], message === 'was kept' ? [1] : []);
		await testDb.db.update(episodes).set({ consecutiveFailureCount: 4 });
		const { row } = await finishDownload(files as unknown as Record<string, number>, {
			seriesId,
			episodeIds,
			seasonNumber: 1,
			title: 'Example.Show.S01E01.German.DL.1080p.WEB-DL-GROUP'
		});

		expect(row.errorMessage).toContain(message);
		expect(searchBulkEpisodes).not.toHaveBeenCalled();
		const [episode] = await testDb.db.select().from(episodes);
		expect(episode.consecutiveFailureCount).toBe(5);
	});
});

describe('a download that is a language case and looks like a release fault', () => {
	it('is refused for its language when every file would cost one', async () => {
		// Asked for episode 2, got episode 1, which the library has in German.
		const { seriesId, episodeIds } = await insertShow([1, 2], [1]);
		const { row } = await finishDownload(
			{ 'Example.Show.S01E01.mkv': 70 },
			{
				seriesId,
				episodeIds: [episodeIds[1]],
				seasonNumber: 1,
				title: 'Example.Show.S01E02.German.DL.1080p.WEB-DL-GROUP'
			}
		);

		expect(row).toMatchObject({ status: 'failed', importFailed: true });
		expect(row.errorMessage).toContain('the existing file with German audio was kept');
		expect(row.errorMessage).toContain(RETRIED);
		expect(row.errorMessage).not.toContain('Release fault');
		const entries = await testDb.db.select().from(blocklist);
		expect(entries.map((entry) => entry.reason)).toEqual(['bad_release']);
		// One search, and it is the language retry.
		expect(searchedEpisodes()).toEqual([[episodeIds[1]]]);
		expect(await recordedSearches()).toEqual([`episode:${episodeIds[1]}`]);
	});

	it('is neither when a refused file lies next to one of no known episode', async () => {
		const { seriesId, episodeIds } = await insertShow([1], [1]);
		const { row } = await finishDownload(
			{ 'Example.Show.S01E01.mkv': 70, 'Example.Show.S05E03.mkv': 70 },
			{ seriesId, episodeIds, seasonNumber: 1, title: GERMAN_PACK }
		);

		// The ordinary failure, which is retried.
		expect(row).toMatchObject({ status: 'failed', importFailed: false });
		expect(row.errorMessage).toMatch(/^Failed to import any episodes; 1 of 2 files not imported/);
		expect(await testDb.db.select().from(blocklist)).toHaveLength(0);
		expect(searchBulkEpisodes).not.toHaveBeenCalled();
	});

	it('is searched once, as a recovery, when none of the wanted episodes arrived (#653)', async () => {
		// Episode 1 is refused, episode 2 is imported, episode 3 was wanted.
		const { seriesId, episodeIds } = await insertShow([1, 2, 3], [1]);
		const { row, reason, dir } = await finishDownload(
			{ 'Example.Show.S01E01.mkv': 70, 'Example.Show.S01E02.mkv': 70 },
			{ seriesId, episodeIds: [episodeIds[2]], seasonNumber: 1, title: GERMAN_PACK }
		);

		expect(row.status).toBe('imported');
		expect(reason).toMatch(/^Release did not contain any of the 1 requested episodes/);
		expect(reason).toContain(RECOVERED);
		expect(reason).not.toContain('Release title claims');
		expect(searchedEpisodes()).toEqual([[episodeIds[2]]]);
		expect(await recordedSearches()).toEqual([`episode:${episodeIds[2]}#`]);
		// The refused file exists nowhere else.
		expect(reason).toContain(`download folder kept: ${asMappedPath(dir)}`);
		expect(existsSync(join(dir, 'Example.Show.S01E01.mkv'))).toBe(true);
		expect(removeDownload).not.toHaveBeenCalled();
	});

	it('is no failed import when only some of its files were refused', async () => {
		// Both episodes were wanted: 1 is refused, 2 is imported.
		const { seriesId, episodeIds } = await insertShow([1, 2], [1]);
		const { row, reason, dir } = await finishDownload(
			{ 'Example.Show.S01E01.mkv': 70, 'Example.Show.S01E02.mkv': 70 },
			{ seriesId, episodeIds, seasonNumber: 1, title: GERMAN_PACK }
		);

		expect(row).toMatchObject({ status: 'imported', importFailed: false });
		expect(reason).toContain(`download folder kept: ${asMappedPath(dir)}`);
		expect(existsSync(join(dir, 'Example.Show.S01E01.mkv'))).toBe(true);
		expect(removeDownload).not.toHaveBeenCalled();
		// The language retry searches; the recovery neither searches nor counts.
		expect(reason).toContain(RETRIED);
		expect(reason).not.toContain(RECOVERED);
		expect(await testDb.db.select().from(blocklist)).toHaveLength(1);
		expect(searchBulkEpisodes).toHaveBeenCalledTimes(1);
		expect((await recordedSearches()).filter((key) => key.endsWith('#'))).toEqual([]);
	});
});
