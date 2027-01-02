import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createTestDb, type TestDatabase } from '../../../test/db-helper.js';
import { downloadClients, downloadQueue, episodes, movies, series } from '#lib/server/db/schema.js';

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

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	},
	get sqlite() {
		return testDb.sqlite;
	},
	initializeDatabase: vi.fn().mockResolvedValue(undefined)
}));

const { buildQueue, buildQueueDetails } = await import('./queue.js');
const { setAutoSearchGloballyPaused } =
	await import('#lib/server/monitoring/global-search-pause.js');

const CLIENT_ID = 'client-1';
const MOVIE_ID = 'movie-1';
const SERIES_ID = 'series-1';

beforeEach(() => {
	testDb.db.delete(downloadQueue).run();
	testDb.db.delete(episodes).run();
	testDb.db.delete(movies).run();
	testDb.db.delete(series).run();
	testDb.db.delete(downloadClients).run();

	testDb.db
		.insert(downloadClients)
		.values({ id: CLIENT_ID, name: 'Client', implementation: 'qbittorrent', host: 'x', port: 1 })
		.run();
	testDb.db.insert(movies).values({ id: MOVIE_ID, tmdbId: 1, title: 'Movie', path: '/m' }).run();
	testDb.db.insert(series).values({ id: SERIES_ID, tmdbId: 2, title: 'Series', path: '/s' }).run();
});

/**
 * Regression test for a real crash: NZBDav's C# client deserializes
 * seasonNumber (and movieId/seriesId/episodeId) as non-nullable int32,
 * regardless of the real Radarr/Sonarr spec marking some of these
 * nullable. Sending an explicit `null` for any of them throws
 * System.Text.Json.JsonException on the client side and breaks polling
 * entirely. Every one of these fields must be a real number, never null.
 */
describe('buildQueue - never emits null for int fields real clients expect non-nullable', () => {
	it('defaults seriesId/episodeId/seasonNumber to 0 when a Sonarr queue row has no season set', async () => {
		testDb.db
			.insert(downloadQueue)
			.values({
				downloadClientId: CLIENT_ID,
				downloadId: 'dl-1',
				title: 'Some.Release',
				status: 'downloading',
				seriesId: SERIES_ID,
				seasonNumber: null
			})
			.run();

		const result = await buildQueue('Sonarr', {
			page: 1,
			pageSize: 10,
			sortKey: null,
			sortDirection: 'default'
		});

		expect(result.records).toHaveLength(1);
		const record = result.records[0];
		expect(record.seasonNumber).toBe(0);
		expect(typeof record.seasonNumber).toBe('number');
		expect(record.episodeId).toBe(0);
		expect(typeof record.episodeId).toBe('number');
		expect(typeof record.seriesId).toBe('number');
		expect(record.seriesId).not.toBeNull();
	});

	it('defaults movieId to 0 rather than null for a Radarr queue row', async () => {
		testDb.db
			.insert(downloadQueue)
			.values({
				downloadClientId: CLIENT_ID,
				downloadId: 'dl-2',
				title: 'Movie.Release',
				status: 'downloading',
				movieId: MOVIE_ID
			})
			.run();

		const result = await buildQueue('Radarr', {
			page: 1,
			pageSize: 10,
			sortKey: null,
			sortDirection: 'default'
		});

		expect(result.records).toHaveLength(1);
		expect(typeof result.records[0].movieId).toBe('number');
		expect(result.records[0].movieId).not.toBeNull();
	});
});

describe('buildQueue - what a client shows as a download in progress', () => {
	const add = (downloadId: string, values: Partial<typeof downloadQueue.$inferInsert>) =>
		testDb.db
			.insert(downloadQueue)
			.values({ downloadClientId: CLIENT_ID, downloadId, title: downloadId, ...values })
			.run();
	const list = async (appName: 'Radarr' | 'Sonarr') =>
		(
			await buildQueue(appName, {
				page: 1,
				pageSize: 10,
				sortKey: null,
				sortDirection: 'default'
			})
		).records;

	it.each([
		['Radarr', { movieId: MOVIE_ID }],
		['Sonarr', { seriesId: SERIES_ID }]
	] as const)('%s: a torrent that seeds on after its import is over', async (appName, media) => {
		add('to-import', { ...media, status: 'seeding' });
		add('seeds-on', { ...media, status: 'seeding-imported' });
		expect((await list(appName)).map((record) => record.downloadId)).toEqual(['to-import']);
	});

	it('names an expected end only when there is one', async () => {
		add('known', { movieId: MOVIE_ID, status: 'downloading', eta: 60 });
		add('unknown', { movieId: MOVIE_ID, status: 'stalled', eta: null });
		const [known, unknown] = await list('Radarr');
		expect(Date.parse(known.estimatedCompletionTime as string)).toBeGreaterThan(Date.now());
		expect(unknown).not.toHaveProperty('estimatedCompletionTime');
		expect(unknown.status).toBe('warning');
	});
});

describe('buildQueueDetails of a series', () => {
	function addDownload(values: Partial<typeof downloadQueue.$inferInsert>) {
		testDb.db
			.insert(downloadQueue)
			.values({
				downloadClientId: CLIENT_ID,
				downloadId: 'dl',
				title: 'Release',
				seriesId: SERIES_ID,
				...values
			})
			.run();
	}

	async function detailsOfSeries() {
		const [{ seriesId }] = await buildQueueDetails('Sonarr', {});
		return buildQueueDetails('Sonarr', { seriesId: seriesId as number });
	}

	it('lists a pack once per episode, each with its season and the size of the pack', async () => {
		testDb.db
			.insert(episodes)
			.values(
				[1, 2].map((seasonNumber) => ({
					id: `e${seasonNumber}`,
					seriesId: SERIES_ID,
					seasonNumber,
					episodeNumber: 1
				}))
			)
			.run();
		addDownload({ status: 'downloading', size: 100, progress: '0.25', episodeIds: ['e1', 'e2'] });

		const records = await detailsOfSeries();
		const pack = { downloadId: 'dl', size: 100, sizeleft: 75 };
		expect(records).toMatchObject([
			{ ...pack, seasonNumber: 1 },
			{ ...pack, seasonNumber: 2 }
		]);
		expect(new Set(records.map((record) => record.episodeId)).size).toBe(2);
	});

	it('answers for an episode of a pack with the record of that episode', async () => {
		testDb.db
			.insert(episodes)
			.values(
				[1, 2].map((seasonNumber) => ({
					id: `e${seasonNumber}`,
					seriesId: SERIES_ID,
					seasonNumber,
					episodeNumber: 1
				}))
			)
			.run();
		addDownload({ status: 'downloading', episodeIds: ['e1', 'e2'] });
		const second = (await detailsOfSeries()).find((record) => record.seasonNumber === 2)!;
		const episodeIds = [second.episodeId as number];
		expect(await buildQueueDetails('Sonarr', { episodeIds })).toEqual([second]);
	});

	it('keeps a failed download while no search for another release follows', async () => {
		addDownload({ status: 'failed', downloadId: 'failed', isAutomatic: true });
		await setAutoSearchGloballyPaused(true);
		try {
			expect(await detailsOfSeries()).toMatchObject([
				{ downloadId: 'failed', trackedDownloadState: 'failed' }
			]);
		} finally {
			await setAutoSearchGloballyPaused(false);
		}
		expect(await buildQueueDetails('Sonarr', {})).toEqual([]);

		// Nothing searches again for a release the user picked.
		addDownload({ status: 'failed', downloadId: 'manual' });
		expect(await buildQueueDetails('Sonarr', {})).toMatchObject([{ downloadId: 'manual' }]);
	});

	it('keeps a download whose episodes are not known', async () => {
		addDownload({ status: 'downloading', seasonNumber: 4, episodeIds: ['deleted'] });
		expect(await detailsOfSeries()).toMatchObject([{ downloadId: 'dl', seasonNumber: 4 }]);
	});

	it('leaves out what failed and what only seeds on after its import', async () => {
		addDownload({ status: 'failed', downloadId: 'failed', isAutomatic: true });
		addDownload({ status: 'seeding-imported', downloadId: 'seeding' });
		addDownload({ status: 'seeding', downloadId: 'to-import' });
		expect(await detailsOfSeries()).toMatchObject([{ downloadId: 'to-import' }]);
	});
});
