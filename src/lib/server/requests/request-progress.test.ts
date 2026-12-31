/**
 * Derived request states: what the queue and the library files say about an
 * approved request. The DB is real.
 */

import { describe, it, expect, afterAll, beforeEach, vi } from 'vitest';
import {
	createTestDb,
	destroyTestDb,
	clearTestDb,
	type TestDatabase
} from '../../../test/db-helper';
import {
	albums,
	artists,
	downloadClients,
	downloadQueue,
	episodes,
	libraries,
	mediaItems,
	movies,
	requests,
	rootFolders,
	series,
	user,
	type RequestRecord
} from '#lib/server/db/schema.js';
import { createTestUser } from '../../../test/fixtures/auth.js';

const testDb: TestDatabase = createTestDb();

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	}
}));

/** TMDB lists two seasons of two episodes; the ids are season * 1000 + episode. */
vi.mock('#lib/server/tmdb.js', () => ({
	tmdb: {
		getSeason: vi.fn(async (_tmdbId: number, season: number) => ({
			episodes: [1, 2].map((episode) => ({
				id: season * 1000 + episode,
				episode_number: episode
			}))
		}))
	}
}));

const { loadRequestProgress } = await import('./request-progress.js');

afterAll(() => destroyTestDb(testDb));

beforeEach(() => {
	clearTestDb(testDb);
	testDb.db.delete(requests).run();
	testDb.db.delete(user).run();
	testDb.db.delete(libraries).run();
	testDb.db
		.insert(user)
		.values(createTestUser({ id: 'u', username: 'viewer', email: 'v@test.local' }))
		.run();
	testDb.db
		.insert(rootFolders)
		.values({ id: 'rf', name: 'M', path: '/m', mediaType: 'movie' })
		.run();
	testDb.db
		.insert(libraries)
		.values({ id: 'lib', name: 'Movies', slug: 'movies', mediaType: 'movie' })
		.run();
	testDb.db
		.insert(downloadClients)
		.values({
			id: 'client',
			name: 'Client',
			implementation: 'qbittorrent',
			host: 'localhost',
			port: 8080
		})
		.run();
});

let sequence = 0;

function addMovie(id: string, hasFile = false) {
	sequence += 1;
	testDb.db
		.insert(movies)
		.values({
			id,
			tmdbId: sequence,
			title: id,
			path: id,
			libraryId: 'lib',
			rootFolderId: 'rf',
			hasFile
		})
		.run();
}

/** A series with episodes `id-<season>x<episode>`; `onDisk` ones have a file. */
function addShow(id: string, seasons: Record<number, number>, onDisk: string[] = []) {
	sequence += 1;
	testDb.db
		.insert(series)
		.values({
			id,
			tmdbId: sequence,
			title: id,
			path: id,
			libraryId: 'lib',
			rootFolderId: 'rf'
		})
		.run();
	for (const [season, count] of Object.entries(seasons)) {
		for (let episode = 1; episode <= count; episode++) {
			const key = `${season}x${episode}`;
			testDb.db
				.insert(episodes)
				.values({
					id: `${id}-${key}`,
					seriesId: id,
					seasonNumber: Number(season),
					episodeNumber: episode,
					hasFile: onDisk.includes(key)
				})
				.run();
		}
	}
}

function addRequest(values: Partial<typeof requests.$inferInsert>): RequestRecord {
	sequence += 1;
	return testDb.db
		.insert(requests)
		.values({
			mediaType: 'movie',
			tmdbId: sequence,
			title: 'Title',
			status: 'approved',
			requestedBy: 'u',
			...values
		})
		.returning()
		.get();
}

function addShowRequest(
	seriesId: string,
	seasons: number[],
	picks: { seasonNumber: number; episodeNumber: number }[] = []
) {
	return addRequest({ mediaType: 'series', seriesId, seasons, episodes: picks });
}

function addDownload(values: Partial<typeof downloadQueue.$inferInsert>) {
	sequence += 1;
	testDb.db
		.insert(downloadQueue)
		.values({
			downloadClientId: 'client',
			downloadId: `dl-${sequence}`,
			title: 'Some.Release',
			status: 'downloading',
			...values
		})
		.run();
}

async function stateOf(request: RequestRecord) {
	return (await loadRequestProgress([request])).get(request.id) ?? null;
}

describe('loadRequestProgress - movies', () => {
	it('reports a queued movie as downloading with coarse progress', async () => {
		addMovie('m1');
		const request = addRequest({ movieId: 'm1' });
		addDownload({ movieId: 'm1', progress: '0.47' });

		expect(await stateOf(request)).toEqual({ derivedStatus: 'downloading', downloadProgress: 40 });
	});

	it.each([
		[[0], 0],
		[[0.099], 0],
		[[0.1], 10],
		[[0.199], 10],
		[[0.2], 20],
		[[0.299], 20],
		[[0.3], 30],
		[[0.399], 30],
		[[0.4], 40],
		[[0.499], 40],
		[[0.5], 50],
		[[0.599], 50],
		[[0.6], 60],
		[[0.699], 60],
		[[0.7], 70],
		[[0.799], 70],
		[[0.8], 80],
		[[0.899], 80],
		[[0.9], 90],
		[[0.999], 90],
		[[1], 100],
		// Equal parts give the step of their common value.
		[[0.7, 0.7, 0.7], 70],
		[[0.1, 0.1, 0.1], 10],
		[[0.9, 0.9, 0.9, 0.9, 0.9, 0.9, 0.9], 90],
		// Mixed values: the mean, rounded down.
		[[0, 1], 50],
		[[0.69, 0.71], 70],
		[[0.2, 0.3, 0.3], 20]
	])('rounds downloads at %j down to %i percent', async (parts, expected) => {
		addMovie('m1');
		const request = addRequest({ movieId: 'm1' });
		for (const part of parts) addDownload({ movieId: 'm1', progress: String(part) });

		expect((await stateOf(request))?.downloadProgress).toBe(expected);
	});

	it.each(['completed', 'postprocessing', 'importing', 'seeding'])(
		'counts a %s download as fully downloaded',
		async (status) => {
			addMovie('m1');
			const request = addRequest({ movieId: 'm1' });
			addDownload({ movieId: 'm1', status, progress: '0.2' });

			expect((await stateOf(request))?.downloadProgress).toBe(100);
		}
	);

	it.each(['imported', 'seeding-imported', 'failed', 'removed'])(
		'ignores a %s row',
		async (status) => {
			addMovie('m1');
			const request = addRequest({ movieId: 'm1' });
			addDownload({ movieId: 'm1', status, progress: '1' });

			expect(await stateOf(request)).toBeNull();
		}
	);

	it.each(['pending', 'awaiting_target', 'failed', 'declined', 'fulfilled'])(
		'derives nothing for a %s request',
		async (status) => {
			addMovie('m1');
			const request = addRequest({ movieId: 'm1', status });
			addDownload({ movieId: 'm1' });

			expect(await stateOf(request)).toBeNull();
		}
	);
});

describe('loadRequestProgress - series', () => {
	it('reports some requested episodes on disk as partially available', async () => {
		addShow('s', { 1: 2 }, ['1x1']);

		expect(await stateOf(addShowRequest('s', [1]))).toEqual({
			derivedStatus: 'partially_available',
			downloadProgress: null
		});
	});

	it('counts a requested season without rows as missing', async () => {
		addShow('s', { 1: 1 }, ['1x1']);

		expect((await stateOf(addShowRequest('s', [1, 2])))?.derivedStatus).toBe('partially_available');
	});

	it('counts only the requested scope', async () => {
		addShow('s', { 1: 1, 2: 2 }, ['1x1']);

		expect(await stateOf(addShowRequest('s', [2]))).toBeNull();
		expect(await stateOf(addShowRequest('s', [], [{ seasonNumber: 2, episodeNumber: 1 }]))).toBe(
			null
		);
	});

	it('prefers downloading over partially available and averages the downloads', async () => {
		addShow('s', { 1: 3 }, ['1x1']);
		const request = addShowRequest('s', [1]);
		addDownload({ seriesId: 's', episodeIds: ['s-1x2'], seasonNumber: 1, progress: '0.2' });
		addDownload({ seriesId: 's', episodeIds: ['s-1x3'], seasonNumber: 1, progress: '0.6' });

		expect(await stateOf(request)).toEqual({ derivedStatus: 'downloading', downloadProgress: 40 });
	});

	it('ignores downloads for episodes outside the request', async () => {
		addShow('s', { 1: 2, 2: 2 });
		const picked = addShowRequest('s', [], [{ seasonNumber: 1, episodeNumber: 2 }]);
		addDownload({ seriesId: 's', episodeIds: ['s-1x1'], seasonNumber: 1 });
		addDownload({ seriesId: 's', episodeIds: ['s-2x1', 's-2x2'], seasonNumber: 2 });

		expect(await stateOf(picked)).toBeNull();
	});

	it('ignores an upgrade of an episode that is already on disk', async () => {
		addShow('s', { 1: 2 }, ['1x1']);
		const request = addShowRequest('s', [1]);
		addDownload({ seriesId: 's', episodeIds: ['s-1x1'], seasonNumber: 1 });

		expect((await stateOf(request))?.derivedStatus).toBe('partially_available');
	});

	it('follows the episode list of a pack that spans several seasons', async () => {
		addShow('s', { 1: 1, 2: 1 });
		const request = addShowRequest('s', [2]);
		addDownload({ seriesId: 's', episodeIds: ['s-1x1', 's-2x1'], seasonNumber: 1 });

		expect((await stateOf(request))?.derivedStatus).toBe('downloading');
	});

	it('matches a season pack without an episode list by its season', async () => {
		addShow('s', { 1: 1, 2: 1 });
		const first = addShowRequest('s', [1]);
		const second = addShowRequest('s', [], [{ seasonNumber: 2, episodeNumber: 1 }]);
		addDownload({ seriesId: 's', seasonNumber: 2 });

		const progress = await loadRequestProgress([first, second]);
		expect(progress.has(first.id)).toBe(false);
		expect(progress.get(second.id)?.derivedStatus).toBe('downloading');
	});

	it('matches a whole-series download while something requested is missing', async () => {
		addShow('s', { 1: 1 });
		const request = addShowRequest('s', [1]);
		addDownload({ seriesId: 's', episodeIds: [] });

		expect((await stateOf(request))?.derivedStatus).toBe('downloading');
	});
});

describe('loadRequestProgress - music', () => {
	it('finds the album download through its media item', async () => {
		testDb.db.insert(artists).values({ id: 'artist', name: 'Artist', mbid: 'a-mbid' }).run();
		testDb.db.insert(mediaItems).values({ id: 'item', kind: 'album', title: 'Album' }).run();
		testDb.db
			.insert(albums)
			.values({ id: 'album', mediaItemId: 'item', artistId: 'artist', title: 'Album' })
			.run();
		const request = addRequest({ mediaType: 'music', tmdbId: null, albumId: 'album' });
		addDownload({ mediaItemId: 'item', progress: '0.55' });

		expect(await stateOf(request)).toEqual({ derivedStatus: 'downloading', downloadProgress: 50 });
	});
});

describe('loadRequestProgress - query count', () => {
	it('does not grow with the number of requests', async () => {
		const select = vi.spyOn(testDb.db, 'select');
		const rows: RequestRecord[] = [];
		const count = async () => {
			select.mockClear();
			await loadRequestProgress(rows);
			return select.mock.calls.length;
		};
		const addPair = (n: number) => {
			addMovie(`m${n}`);
			addShow(`s${n}`, { 1: 2 }, ['1x1']);
			rows.push(addRequest({ movieId: `m${n}` }), addShowRequest(`s${n}`, [1]));
			addDownload({ movieId: `m${n}` });
		};

		addPair(0);
		const forTwo = await count();
		for (let n = 1; n <= 10; n++) addPair(n);

		expect(await count()).toBe(forTwo);
		// Queue and episodes; no music row, so no album lookup.
		expect(forTwo).toBe(2);
		select.mockRestore();
	});

	it('reads nothing when no row is approved', async () => {
		const select = vi.spyOn(testDb.db, 'select');
		const request = addRequest({ status: 'pending' });
		select.mockClear();

		expect((await loadRequestProgress([request])).size).toBe(0);
		expect(select).not.toHaveBeenCalled();
		select.mockRestore();
	});
});

describe('loadRequestProgress - a series stored in another episode order', () => {
	/** TMDB's two seasons of two, stored as a single season of four. */
	function addAbsoluteShow(onDisk: number[]) {
		testDb.db
			.insert(series)
			.values({
				id: 'abs',
				tmdbId: 5000,
				title: 'abs',
				path: 'abs',
				libraryId: 'lib',
				rootFolderId: 'rf',
				episodeOrdering: 'tmdb_group',
				episodeGroupId: 'group'
			})
			.run();
		[1001, 1002, 2001, 2002].forEach((tmdbId, index) => {
			testDb.db
				.insert(episodes)
				.values({
					id: `abs-${index + 1}`,
					seriesId: 'abs',
					tmdbId,
					seasonNumber: 1,
					episodeNumber: index + 1,
					hasFile: onDisk.includes(index + 1)
				})
				.run();
		});
	}

	it('judges the requested season by TMDB episode id, not by number', async () => {
		addAbsoluteShow([3]);
		const second = addShowRequest('abs', [2]);
		const first = addShowRequest('abs', [1]);

		const result = await loadRequestProgress([second, first]);

		expect(result.get(second.id)?.derivedStatus).toBe('partially_available');
		expect(result.has(first.id)).toBe(false);
	});

	it('matches a queued season against the number the library stores', async () => {
		addAbsoluteShow([]);
		testDb.db
			.insert(downloadQueue)
			.values({
				downloadClientId: 'client',
				downloadId: 'pack',
				seriesId: 'abs',
				seasonNumber: 1,
				title: 'pack',
				status: 'downloading',
				progress: '0.5'
			})
			.run();
		const request = addShowRequest('abs', [2]);

		const result = await loadRequestProgress([request]);

		expect(result.get(request.id)).toEqual({
			derivedStatus: 'downloading',
			downloadProgress: 50
		});
	});
});
