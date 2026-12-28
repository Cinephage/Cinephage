/**
 * Integration tests for the REAL DownloadMonitorService.updateQueueItem
 * stalled-clock semantics across failed -> recovered transitions.
 *
 * Root cause context (production incident 2026-08-27): a queue row that was
 * marked failed (stalled-timeout removed its torrent) keeps its old
 * `stalledSince` timestamp. When a NEW grab of the same torrent re-activates
 * the row (failed -> stalled recovery), the preserved stale timestamp makes
 * handleStalledDownloads() instantly delete the brand-new torrent from the
 * client - the "add, removed 1 second later" grab loop.
 *
 * A re-grab after failure is a NEW download attempt: the stalled clock must
 * restart. The anti-flap rule (keep the clock across metaDL flapping) only
 * applies within one continuous torrent instance.
 */

import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { createTestDb, destroyTestDb, clearTestDb } from '../../../../test/db-helper';
import {
	downloadClients,
	downloadQueue,
	blocklist,
	deadDownloadSearches,
	episodes,
	monitoringSettings,
	movies,
	seasons,
	series
} from '#lib/server/db/schema.js';
import type { DownloadClient } from '#lib/types/downloadClient.js';
import type { DownloadInfo } from '../core/interfaces';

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

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	},
	get sqlite() {
		return testDb.sqlite;
	},
	initializeDatabase: vi.fn().mockResolvedValue(undefined)
}));

const removeDownload = vi.fn().mockResolvedValue(undefined);
vi.mock('../DownloadClientManager', () => ({
	getDownloadClientManager: () => ({
		getClientInstance: vi.fn().mockResolvedValue({ removeDownload })
	})
}));

const searchForMovie = vi.fn().mockResolvedValue({ success: true, releaseName: 'Other.Release' });
const searchBulkEpisodes = vi.fn().mockResolvedValue({ results: [], summary: { grabbed: 1 } });
vi.mock('#lib/server/library/searchOnAdd/index.js', () => ({
	searchOnAdd: { searchForMovie, searchBulkEpisodes }
}));

const { getDownloadMonitor } = await import('./DownloadMonitorService');

const CLIENT_ID = randomUUID();

function makeClient(): DownloadClient {
	return {
		id: CLIENT_ID,
		name: 'qbit',
		implementation: 'qbittorrent',
		enabled: true,
		host: 'localhost',
		port: 8080,
		useSsl: false,
		hasPassword: false,
		hasApiToken: false,
		removeAfterImport: false,
		allowMovies: true,
		allowTv: true,
		allowMusic: true,
		movieCategory: 'movies',
		tvCategory: 'tv',
		recentPriority: 'normal',
		olderPriority: 'normal',
		initialState: 'start',
		downloadPathLocal: '/downloads',
		priority: 1
	};
}

function makeDownload(overrides: Partial<DownloadInfo> = {}): DownloadInfo {
	return {
		hash: randomUUID().replace(/-/g, ''),
		name: 'Dead.Public.Torrent.2020',
		status: 'stalled',
		progress: 0,
		size: 1_000_000,
		downloadSpeed: 0,
		uploadSpeed: 0,
		eta: 0,
		ratio: 0,
		savePath: '/downloads',
		...overrides
	} as DownloadInfo;
}

async function insertQueueRow(
	overrides: Partial<typeof downloadQueue.$inferInsert> = {}
): Promise<typeof downloadQueue.$inferSelect> {
	const id = randomUUID();
	await testDb.db.insert(downloadQueue).values({
		id,
		downloadClientId: CLIENT_ID,
		downloadId: `hash-${id}`,
		title: `Test.Release.${id}`,
		protocol: 'torrent',
		status: 'downloading',
		addedAt: new Date(Date.now() - 60 * 60_000).toISOString(),
		...overrides
	});
	const [row] = await testDb.db.select().from(downloadQueue).where(eq(downloadQueue.id, id));
	return row;
}

async function getRow(id: string) {
	const [row] = await testDb.db.select().from(downloadQueue).where(eq(downloadQueue.id, id));
	return row;
}

async function callUpdateQueueItem(row: typeof downloadQueue.$inferSelect, download: DownloadInfo) {
	const service = getDownloadMonitor();
	// @ts-expect-error - exercising the private update method directly
	await service.updateQueueItem(row, download, makeClient());
}

beforeAll(async () => {
	// client row inserted per-test in beforeEach (clearTestDb wipes it)
});

afterAll(() => {
	destroyTestDb(testDb);
});

beforeEach(async () => {
	clearTestDb(testDb);
	await testDb.db.insert(downloadClients).values({
		id: CLIENT_ID,
		name: 'qbit',
		implementation: 'qbittorrent',
		enabled: true,
		host: 'localhost',
		port: 8080,
		useSsl: false,
		movieCategory: 'movies',
		tvCategory: 'tv'
	});
});

describe('updateQueueItem stalled clock across failed recovery', () => {
	it('does not persist the client save-path root when torrent metadata is unavailable', async () => {
		// #532: a metadata-less magnet reports an empty contentPath and the
		// save root as savePath. Storing that root as outputPath let recovery
		// adopt every other torrent under it, so it must stay null until the
		// client reports a real per-torrent content path.
		const row = await insertQueueRow({ outputPath: null, clientDownloadPath: null });

		await callUpdateQueueItem(row, makeDownload({ contentPath: '', savePath: '/downloads' }));

		const updated = await getRow(row.id);
		expect(updated?.outputPath).toBeNull();
		expect(updated?.clientDownloadPath).toBeNull();
	});

	it('stores the content path once torrent metadata resolves', async () => {
		const row = await insertQueueRow({ outputPath: null, clientDownloadPath: null });

		await callUpdateQueueItem(
			row,
			makeDownload({
				contentPath: '/downloads/tv/Show.S01E01',
				savePath: '/downloads/tv',
				status: 'downloading',
				progress: 0.2
			})
		);

		const updated = await getRow(row.id);
		expect(updated?.outputPath).toBe('/downloads/tv/Show.S01E01');
		expect(updated?.clientDownloadPath).toBe('/downloads/tv/Show.S01E01');
	});

	it('keeps the savePath fallback for usenet downloads', async () => {
		const row = await insertQueueRow({ protocol: 'usenet', outputPath: null });

		await callUpdateQueueItem(
			row,
			makeDownload({ contentPath: '', savePath: '/downloads/movies/Release' })
		);

		const updated = await getRow(row.id);
		expect(updated?.outputPath).toBe('/downloads/movies/Release');
	});
	it('clears stale stalledSince when a failed row recovers to stalled (re-grab of same torrent)', async () => {
		const staleTimestamp = new Date(Date.now() - 4 * 24 * 60 * 60_000).toISOString();
		const row = await insertQueueRow({
			status: 'failed',
			stalledSince: staleTimestamp,
			errorMessage: 'Download stalled - no seeds or peers available'
		});

		await callUpdateQueueItem(row, makeDownload());

		const updated = await getRow(row.id);
		expect(updated?.status).toBe('stalled');
		expect(updated?.stalledSince).toBeNull();
	});

	it('restarts the stalled clock fresh on recovery, not at the old timestamp', async () => {
		const staleTimestamp = new Date(Date.now() - 4 * 24 * 60 * 60_000).toISOString();
		const row = await insertQueueRow({ status: 'failed', stalledSince: staleTimestamp });

		await callUpdateQueueItem(row, makeDownload());

		const updated = await getRow(row.id);
		// The clock must not carry the old value: a fresh stalled timer either starts
		// now or is null (to be stamped by the next stalled poll) - never the stale one.
		expect(updated?.stalledSince).not.toBe(staleTimestamp);
	});

	it('keeps the stalled clock within one continuous instance (anti-flap preserved)', async () => {
		const firstStall = new Date(Date.now() - 10 * 60_000).toISOString();
		const row = await insertQueueRow({ status: 'stalled', stalledSince: firstStall });

		// Poll again while still stalled on the SAME torrent instance
		await callUpdateQueueItem(row, makeDownload());

		const updated = await getRow(row.id);
		expect(updated?.stalledSince).toBe(firstStall);
	});

	it('clears stale stalledSince when a failed row recovers to downloading', async () => {
		const staleTimestamp = new Date(Date.now() - 4 * 24 * 60 * 60_000).toISOString();
		const row = await insertQueueRow({ status: 'failed', stalledSince: staleTimestamp });

		await callUpdateQueueItem(
			row,
			makeDownload({ status: 'downloading', progress: 0.1, downloadSpeed: 500_000 })
		);

		const updated = await getRow(row.id);
		expect(updated?.status).toBe('downloading');
		expect(updated?.stalledSince).toBeNull();
	});
});

describe('updateQueueItem error message across failed recovery', () => {
	const completed = () =>
		makeDownload({
			status: 'completed',
			progress: 1,
			contentPath: '/downloads/movies/Some.Release.2024'
		});

	it('clears the error of a failed row the client reports as healthy again', async () => {
		const row = await insertQueueRow({
			status: 'failed',
			importAttempts: 3,
			errorMessage: 'No video files found in download'
		});

		await callUpdateQueueItem(row, completed());

		const updated = await getRow(row.id);
		expect(updated?.status).toBe('completed');
		expect(updated?.errorMessage).toBeNull();
	});

	it('keeps the last import error once the import budget is spent (#784)', async () => {
		// The next import request fails this row for good, and the terminal
		// message is built from the reason still on the row.
		const row = await insertQueueRow({
			status: 'failed',
			importAttempts: 10,
			errorMessage: 'No video files found in download'
		});

		await callUpdateQueueItem(row, completed());

		const updated = await getRow(row.id);
		expect(updated?.status).toBe('completed');
		expect(updated?.errorMessage).toBe('No video files found in download');
	});
});

describe('updateQueueItem auto-blocklists on the generic failed transition (issue #618)', () => {
	it('blocklists a usenet download the client reports as errored', async () => {
		const row = await insertQueueRow({
			protocol: 'usenet',
			status: 'downloading',
			title: 'Some.Usenet.Release.2024'
		});

		await callUpdateQueueItem(
			row,
			makeDownload({ status: 'error', errorMessage: 'PAR2 repair failed' })
		);

		const updated = await getRow(row.id);
		expect(updated?.status).toBe('failed');

		const entries = await testDb.db
			.select()
			.from(blocklist)
			.where(eq(blocklist.title, 'Some.Usenet.Release.2024'));
		expect(entries).toHaveLength(1);
		expect(entries[0].reason).toBe('download_failed');
		expect(entries[0].protocol).toBe('usenet');
	});

	it('blocklists a torrent download the client reports as errored', async () => {
		const row = await insertQueueRow({
			protocol: 'torrent',
			status: 'downloading',
			title: 'Some.Torrent.Release.2024',
			infoHash: 'abc123'
		});

		await callUpdateQueueItem(
			row,
			makeDownload({ status: 'error', errorMessage: 'Tracker banned' })
		);

		const entries = await testDb.db
			.select()
			.from(blocklist)
			.where(eq(blocklist.title, 'Some.Torrent.Release.2024'));
		expect(entries).toHaveLength(1);
		expect(entries[0].infoHash).toBe('abc123');
	});

	it('increments the movie consecutive-failure count (not just markFailed - #658 regression)', async () => {
		const movieId = randomUUID();
		await testDb.db
			.insert(movies)
			.values({ id: movieId, tmdbId: 99, title: 'Avatar: Seven Havens', path: '/movies/test' });

		const row = await insertQueueRow({
			protocol: 'usenet',
			status: 'downloading',
			title: 'Avatar.Seven.Havens.S01E13.2024',
			movieId
		});

		await callUpdateQueueItem(
			row,
			makeDownload({
				status: 'error',
				errorMessage: "Missing articles: NZB is likely DMCA'd or expired"
			})
		);

		const [movie] = await testDb.db.select().from(movies).where(eq(movies.id, movieId));
		expect(movie.consecutiveFailureCount).toBe(1);
	});

	it('does not blocklist a transition that stays non-failed', async () => {
		const row = await insertQueueRow({
			status: 'downloading',
			title: 'Still.Downloading.2024'
		});

		await callUpdateQueueItem(
			row,
			makeDownload({ status: 'downloading', progress: 0.5, downloadSpeed: 100_000 })
		);

		const entries = await testDb.db
			.select()
			.from(blocklist)
			.where(eq(blocklist.title, 'Still.Downloading.2024'));
		expect(entries).toHaveLength(0);
	});
});

describe('updateQueueItem searches again after a client-reported failure', () => {
	const research = () => getDownloadMonitor() as unknown as { lastResearch: Promise<void> };

	/** The search runs in the background; wait for the one this test started, if any. */
	const researchDone = () => research().lastResearch;

	const clientFailure = () =>
		makeDownload({ status: 'error', errorMessage: 'Aborted, cannot be completed' });

	async function insertMovie(overrides: Partial<typeof movies.$inferInsert> = {}) {
		const id = randomUUID();
		await testDb.db.insert(movies).values({
			id,
			tmdbId: Math.floor(Math.random() * 1e6),
			title: 'A Movie',
			path: `/movies/${id}`,
			monitored: true,
			hasFile: false,
			...overrides
		});
		return id;
	}

	/** A series with its first season, both monitored unless the test says otherwise. */
	async function insertShow(overrides: { seriesMonitored?: boolean } = {}) {
		const seriesId = randomUUID();
		await testDb.db.insert(series).values({
			id: seriesId,
			tmdbId: Math.floor(Math.random() * 1e6),
			title: 'A Show',
			path: `/tv/${seriesId}`,
			monitored: overrides.seriesMonitored ?? true
		});
		const seasonId = randomUUID();
		await testDb.db.insert(seasons).values({ id: seasonId, seriesId, seasonNumber: 1 });
		return { seriesId, seasonId };
	}

	async function failureCount(movieId: string) {
		const [movie] = await testDb.db.select().from(movies).where(eq(movies.id, movieId));
		return movie.consecutiveFailureCount;
	}

	beforeEach(() => {
		testDb.db.delete(monitoringSettings).run();
		vi.clearAllMocks();
		// Forget the search of the test before.
		research().lastResearch = Promise.resolve();
	});

	it('searches the movie again right away when the client fails an automatic grab', async () => {
		const movieId = await insertMovie();
		const row = await insertQueueRow({
			protocol: 'usenet',
			title: 'A.Movie.2024.1080p.WEB-GRP',
			movieId,
			isAutomatic: true
		});
		// The failed release has to be on the blocklist before the search runs,
		// or the search would grab it again.
		let blocklistedWhenSearching = 0;
		searchForMovie.mockImplementationOnce(async () => {
			blocklistedWhenSearching = (await testDb.db.select().from(blocklist)).length;
			return { success: true, releaseName: 'Other.Release' };
		});

		await callUpdateQueueItem(row, clientFailure());
		await researchDone();

		expect(searchForMovie).toHaveBeenCalledTimes(1);
		expect(searchForMovie).toHaveBeenCalledWith(
			expect.objectContaining({ movieId, bypassMonitoring: false })
		);
		expect(blocklistedWhenSearching).toBe(1);
	});

	it('keeps the failed row and leaves the job in the client', async () => {
		const row = await insertQueueRow({
			protocol: 'usenet',
			movieId: await insertMovie(),
			isAutomatic: true
		});

		await callUpdateQueueItem(row, clientFailure());
		await researchDone();

		const updated = await getRow(row.id);
		expect(updated?.status).toBe('failed');
		expect(updated?.errorMessage).toBe('Aborted, cannot be completed');
		expect(removeDownload).not.toHaveBeenCalled();
	});

	it('does not replace a manual grab', async () => {
		const row = await insertQueueRow({
			protocol: 'usenet',
			title: 'Manual.Grab.2024.1080p.WEB-GRP',
			movieId: await insertMovie(),
			isAutomatic: false
		});

		await callUpdateQueueItem(row, clientFailure());
		await researchDone();

		expect(searchForMovie).not.toHaveBeenCalled();
		// The release itself is still blocklisted, as before (#618).
		const entries = await testDb.db
			.select()
			.from(blocklist)
			.where(eq(blocklist.title, 'Manual.Grab.2024.1080p.WEB-GRP'));
		expect(entries).toHaveLength(1);
	});

	it('searches the monitored episodes that still lack a file, as an automatic search', async () => {
		const { seriesId, seasonId } = await insertShow();
		const [missing, unmonitored, present] = [randomUUID(), randomUUID(), randomUUID()];
		const episode = { seriesId, seasonId, seasonNumber: 1 };
		await testDb.db.insert(episodes).values([
			{ ...episode, id: missing, episodeNumber: 1, monitored: true, hasFile: false },
			{ ...episode, id: unmonitored, episodeNumber: 2, monitored: false, hasFile: false },
			{ ...episode, id: present, episodeNumber: 3, monitored: true, hasFile: true }
		]);
		const row = await insertQueueRow({
			protocol: 'usenet',
			seriesId,
			seasonNumber: 1,
			episodeIds: [missing, unmonitored, present],
			isAutomatic: true
		});

		await callUpdateQueueItem(row, clientFailure());
		await researchDone();

		expect(searchBulkEpisodes).toHaveBeenCalledTimes(1);
		expect(searchBulkEpisodes).toHaveBeenCalledWith([missing], undefined, {
			searchSource: 'automatic',
			requireMonitored: true
		});
	});

	it.each([
		['an unmonitored movie', { monitored: false }],
		['a movie whose automatic search is paused', { autoSearchPaused: true }],
		// A failed upgrade: the scheduled upgrade search decides about the next one.
		['a movie that already has a file', { hasFile: true }]
	])('does not search %s', async (_name, movie) => {
		const row = await insertQueueRow({
			protocol: 'usenet',
			movieId: await insertMovie(movie),
			isAutomatic: true
		});

		await callUpdateQueueItem(row, clientFailure());
		await researchDone();

		expect((await getRow(row.id))?.status).toBe('failed');
		expect(searchForMovie).not.toHaveBeenCalled();
	});

	it('does not search the episodes of a series that is no longer monitored', async () => {
		const { seriesId, seasonId } = await insertShow({ seriesMonitored: false });
		const episodeId = randomUUID();
		await testDb.db.insert(episodes).values({
			id: episodeId,
			seriesId,
			seasonId,
			seasonNumber: 1,
			episodeNumber: 1,
			monitored: true,
			hasFile: false
		});
		const row = await insertQueueRow({
			protocol: 'usenet',
			seriesId,
			seasonNumber: 1,
			episodeIds: [episodeId],
			isAutomatic: true
		});

		await callUpdateQueueItem(row, clientFailure());
		await researchDone();

		expect(searchBulkEpisodes).not.toHaveBeenCalled();
	});

	it('does not search a movie that this failure brings to the failure cap (#658)', async () => {
		const movieId = await insertMovie({ consecutiveFailureCount: 4 });
		const row = await insertQueueRow({ protocol: 'usenet', movieId, isAutomatic: true });

		await callUpdateQueueItem(row, clientFailure());
		await researchDone();

		expect(await failureCount(movieId)).toBe(5);
		expect(searchForMovie).not.toHaveBeenCalled();
	});

	it('does not search when the failed release could not be blocklisted', async () => {
		const { blocklistService } =
			await import('#lib/server/monitoring/specifications/BlocklistSpecification.js');
		const write = vi.spyOn(blocklistService, 'addToBlocklist').mockImplementation(() => {
			throw new Error('database is locked');
		});
		try {
			const movieId = await insertMovie();
			const row = await insertQueueRow({ protocol: 'usenet', movieId, isAutomatic: true });

			await callUpdateQueueItem(row, clientFailure());
			await researchDone();

			// Failed and counted as before. Only the search is left out: it
			// would find the release that just failed again.
			expect((await getRow(row.id))?.status).toBe('failed');
			expect(await failureCount(movieId)).toBe(1);
			expect(await testDb.db.select().from(blocklist)).toHaveLength(0);
			expect(searchForMovie).not.toHaveBeenCalled();
		} finally {
			write.mockRestore();
		}
	});

	it('does not search while automatic search is paused globally', async () => {
		await testDb.db
			.insert(monitoringSettings)
			.values({ key: 'auto_search_globally_paused', value: 'true' });
		const row = await insertQueueRow({
			protocol: 'usenet',
			movieId: await insertMovie(),
			isAutomatic: true
		});

		await callUpdateQueueItem(row, clientFailure());
		await researchDone();

		expect((await getRow(row.id))?.status).toBe('failed');
		expect(searchForMovie).not.toHaveBeenCalled();
	});

	/** Downloads of one movie that fail one after the other. */
	async function failInARow(movieId: string, count: number, protocol: 'usenet' | 'torrent') {
		for (let i = 0; i < count; i++) {
			const row = await insertQueueRow({ protocol, movieId, isAutomatic: true });
			await callUpdateQueueItem(row, clientFailure());
			await researchDone();
			expect((await getRow(row.id))?.status).toBe('failed');
		}
	}

	it('searches the same movie at most once a day for torrents', async () => {
		await failInARow(await insertMovie(), 2, 'torrent');
		expect(searchForMovie).toHaveBeenCalledTimes(1);
	});

	it('searches the same movie at most three times a day for usenet', async () => {
		const movieId = await insertMovie();
		await failInARow(movieId, 2, 'usenet');
		expect(searchForMovie).toHaveBeenCalledTimes(2);

		// The failure cap is not what stops it: a success in between clears that.
		await testDb.db.update(movies).set({ consecutiveFailureCount: 0 });
		await failInARow(movieId, 3, 'usenet');
		expect(searchForMovie).toHaveBeenCalledTimes(3);

		// Another movie has its own budget, and the next day brings a new one.
		await failInARow(await insertMovie(), 1, 'usenet');
		expect(searchForMovie).toHaveBeenCalledTimes(4);
		await testDb.db
			.update(deadDownloadSearches)
			.set({ searchedAt: new Date(Date.now() - 25 * 60 * 60_000).toISOString() });
		await failInARow(movieId, 1, 'usenet');
		expect(searchForMovie).toHaveBeenCalledTimes(5);
	});

	it.each([
		['usenet', 2, 3],
		['torrent', 0, 1]
	] as const)(
		'keeps to the limit when several %s downloads fail at once',
		async (protocol, earlier, limit) => {
			const movieId = await insertMovie();
			await failInARow(movieId, earlier, protocol);
			await testDb.db.update(movies).set({ consecutiveFailureCount: 0 });

			const jobs = [];
			for (let i = 0; i < 3; i++) {
				jobs.push(await insertQueueRow({ protocol, movieId, isAutomatic: true }));
			}
			const monitor = getDownloadMonitor();
			await Promise.all(jobs.map((job) => monitor.researchAfterFailure(job, { manual: false })));
			expect(searchForMovie).toHaveBeenCalledTimes(limit);
		}
	);

	it('counts a usenet search as the one search of a dead torrent', async () => {
		const movieId = await insertMovie();
		await failInARow(movieId, 1, 'usenet');
		await failInARow(movieId, 1, 'torrent');
		expect(searchForMovie).toHaveBeenCalledTimes(1);
	});

	it('leaves the scheduled searches their backoff', async () => {
		const lastSearchTime = new Date().toISOString();
		const movieId = await insertMovie({ lastSearchTime });
		await failInARow(movieId, 1, 'usenet');
		const [movie] = await testDb.db.select().from(movies).where(eq(movies.id, movieId));
		expect(movie.lastSearchTime).toBe(lastSearchTime);
	});

	it('survives a search that fails', async () => {
		searchForMovie.mockRejectedValueOnce(new Error('indexer down'));
		await failInARow(await insertMovie(), 1, 'usenet');
		expect(searchForMovie).toHaveBeenCalledTimes(1);
	});

	it('searches once when the same job fails, runs again and fails again within a day', async () => {
		const movieId = await insertMovie();
		const row = await insertQueueRow({ protocol: 'usenet', movieId, isAutomatic: true });
		await callUpdateQueueItem(row, clientFailure());
		await researchDone();

		// The client picks the job up again (a retry in the client, a repair).
		await callUpdateQueueItem(
			await getRow(row.id),
			makeDownload({ status: 'downloading', progress: 0.4 })
		);
		const revived = await getRow(row.id);
		expect(revived.status).toBe('downloading');
		await callUpdateQueueItem(revived, clientFailure());
		await researchDone();

		expect((await getRow(row.id))?.status).toBe('failed');
		expect(searchForMovie).toHaveBeenCalledTimes(1);
	});

	it.each([
		['once', 'torrent', 1],
		['three times', 'usenet', 3]
	] as const)('searches the same episode at most %s a day for %s', async (_, protocol, limit) => {
		const { seriesId, seasonId } = await insertShow();
		const [first, second] = [randomUUID(), randomUUID()];
		const episode = { seriesId, seasonId, seasonNumber: 1, monitored: true, hasFile: false };
		await testDb.db.insert(episodes).values([
			{ ...episode, id: first, episodeNumber: 1 },
			{ ...episode, id: second, episodeNumber: 2 }
		]);
		const failedDownloadOf = async (episodeIds: string[]) =>
			callUpdateQueueItem(
				await insertQueueRow({
					protocol,
					seriesId,
					seasonNumber: 1,
					episodeIds,
					isAutomatic: true
				}),
				clientFailure()
			);

		for (let i = 0; i < limit; i++) {
			await failedDownloadOf([first]);
			await researchDone();
		}
		// A pack with both episodes fails the same day: only the episode that
		// has a search left is searched.
		await failedDownloadOf([first, second]);
		await researchDone();

		expect(searchBulkEpisodes.mock.calls.map((call) => call[0])).toEqual([
			...Array(limit).fill([first]),
			[second]
		]);
	});
});
