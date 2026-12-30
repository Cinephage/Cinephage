/**
 * The release feed against a real in-memory DB. What the indexers return and
 * what the search service does with the candidates is given.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { like } from 'drizzle-orm';
import { createTestDb, destroyTestDb, type TestDatabase } from '../../../../test/db-helper.js';
import {
	alternateTitles,
	episodes,
	monitoringHistory,
	monitoringSettings,
	movies,
	rootFolders,
	seasons,
	series,
	taskSettings
} from '#lib/server/db/schema.js';
import type { NewestReleasesOptions } from '#lib/server/indexers/search/SearchOrchestrator.js';
import type { IndexerSearchResult, ReleaseResult } from '#lib/server/indexers/types/index.js';
import type { ReleaseCandidates } from '../search/candidate-run.js';
import type { ItemSearchResult, SearchResults } from '../search/MonitoringSearchService.js';

const testDb: TestDatabase = createTestDb();

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	},
	get sqlite() {
		return testDb.sqlite;
	}
}));

const mocks = vi.hoisted(() => ({
	fetch: vi.fn(),
	indexers: vi.fn(),
	grab: vi.fn(),
	importsWaiting: vi.fn()
}));

vi.mock('#lib/server/indexers/IndexerManager.js', () => ({
	getIndexerManager: async () => ({
		fetchNewestReleases: mocks.fetch,
		getIndexers: mocks.indexers
	})
}));
vi.mock('../search/MonitoringSearchService.js', () => ({
	monitoringSearchService: { grabFromCandidates: mocks.grab }
}));
vi.mock('#lib/server/arr-import/imported-files.js', () => ({
	importedFiles: { areWaiting: mocks.importsWaiting }
}));

const { ReleaseFeedService, MAX_PAGES_PER_INDEXER } = await import('./ReleaseFeedService.js');
const { fingerprint, MAX_SEEN_RELEASES } = await import('./seen-releases.js');
const { setAutoSearchGloballyPaused } = await import('../global-search-pause.js');
const { taskSettingsService } = await import('#lib/server/tasks/TaskSettingsService.js');
const { executeReleaseFeedSyncTask } = await import('../tasks/ReleaseFeedSyncTask.js');

const PAGE_SIZE = 3;

/** What every indexer has published, newest first; an error stands for one that is down. */
let published: Record<string, ReleaseResult[] | Error>;
let failingFromOffset: number;

function release(title: string, overrides: Partial<ReleaseResult> = {}): ReleaseResult {
	return {
		guid: title,
		title,
		downloadUrl: `https://example.test/${title}`,
		publishDate: new Date(),
		size: 3_000_000_000,
		indexerId: 'a',
		indexerName: 'a',
		protocol: 'usenet',
		categories: [2040],
		...overrides
	};
}

const numbered = (from: number, to: number) =>
	Array.from({ length: from - to + 1 }, (_, i) => release(`Unknown.Thing.${from - i}.2020-GRP`));

function searchResults(items: ItemSearchResult[]): SearchResults {
	return {
		items,
		summary: {
			searched: items.length,
			found: items.length,
			grabbed: items.filter((item) => item.grabbed).length,
			skipped: 0,
			errors: items.filter((item) => item.error).length
		}
	};
}

function remembered(): Record<string, string[]> {
	return Object.fromEntries(
		testDb.db
			.select()
			.from(monitoringSettings)
			.where(like(monitoringSettings.key, 'release_feed%'))
			.all()
			.map(({ key, value }) => [key.replace('release_feed_seen_', ''), JSON.parse(value)])
	);
}

function seedMovie(overrides: Partial<typeof movies.$inferInsert> = {}) {
	testDb.db
		.insert(movies)
		.values({
			id: 'movie-1',
			tmdbId: 11,
			imdbId: 'tt0000011',
			title: 'Test Movie',
			originalTitle: 'Der Testfilm',
			year: 2020,
			path: 'Test Movie (2020)',
			rootFolderId: 'rf',
			monitored: true,
			...overrides
		})
		.run();
}

function seedSeries(overrides: Partial<typeof series.$inferInsert> = {}) {
	testDb.db
		.insert(series)
		.values({
			id: 'series-1',
			tmdbId: 22,
			tvdbId: 222,
			title: 'Test Show',
			year: 2015,
			path: 'Test Show',
			rootFolderId: 'rf',
			monitored: true,
			...overrides
		})
		.run();
}

function seedAlternateTitle(mediaType: 'movie' | 'series', mediaId: string, title: string) {
	testDb.db
		.insert(alternateTitles)
		.values({ mediaType, mediaId, title, cleanTitle: title.toLowerCase(), source: 'tmdb' })
		.run();
}

const sync = () => new ReleaseFeedService().sync();

/** The titles handed over in the last run, by item. */
function candidates(): Record<string, string[]> {
	const given = mocks.grab.mock.calls.at(-1)?.[0] as ReleaseCandidates | undefined;
	return Object.fromEntries(
		[...(given?.movies ?? []), ...(given?.series ?? [])].map(([id, releases]) => [
			id,
			releases.map(({ title }) => title)
		])
	);
}

afterAll(() => destroyTestDb(testDb));

beforeEach(() => {
	for (const table of [
		monitoringHistory,
		monitoringSettings,
		alternateTitles,
		episodes,
		seasons,
		series,
		movies,
		rootFolders,
		taskSettings
	]) {
		testDb.db.delete(table).run();
	}
	testDb.db
		.insert(rootFolders)
		.values({ id: 'rf', name: 'Media', path: '/media', mediaType: 'movie' })
		.run();
	vi.clearAllMocks();
	published = {};
	failingFromOffset = Infinity;
	mocks.fetch.mockImplementation(
		async ({ indexerIds, offset = 0 }: NewestReleasesOptions = {}): Promise<
			IndexerSearchResult[]
		> =>
			Object.entries(published)
				.filter(([id]) => !indexerIds || indexerIds.includes(id))
				.map(([id, releases]) => {
					const failed = releases instanceof Error || offset >= failingFromOffset;
					const results = failed ? [] : releases.slice(offset, offset + PAGE_SIZE);
					return {
						indexerId: id,
						indexerName: id,
						results,
						searchTimeMs: 1,
						error: failed ? 'HTTP 500' : undefined
					};
				})
	);
	mocks.indexers.mockImplementation(async () => Object.keys(published).map((id) => ({ id })));
	mocks.importsWaiting.mockResolvedValue(false);
	mocks.grab.mockResolvedValue(searchResults([]));
});

describe('reading the feed', () => {
	it('reads one page of an indexer it has not read before', async () => {
		published = { a: numbered(9, 1) };

		const result = await sync();

		expect(mocks.fetch).toHaveBeenCalledOnce();
		expect(result).toMatchObject({ indexersAsked: 1, releasesSeen: 3, releasesNew: 3 });
		expect(remembered().a).toHaveLength(3);
	});

	it('only looks at what is new since the last run', async () => {
		seedMovie();
		published = { a: [release('Test.Movie.2020.720p.WEB-DL-OLD')] };
		await sync();
		published = {
			a: [release('Test.Movie.2020.1080p.WEB-DL-NEW'), release('Test.Movie.2020.720p.WEB-DL-OLD')]
		};

		const result = await sync();

		expect(result).toMatchObject({ releasesSeen: 2, releasesNew: 1, releasesMatched: 1 });
		expect(candidates()).toEqual({ 'movie-1': ['Test.Movie.2020.1080p.WEB-DL-NEW'] });

		mocks.grab.mockClear();
		await sync();
		expect(mocks.grab).not.toHaveBeenCalled();
	});

	it('reads one page again after an indexer had nothing', async () => {
		published = { a: [] };
		await sync();
		expect(remembered()).toEqual({ a: [] });
		published = { a: numbered(7, 1) };

		const result = await sync();

		expect(mocks.fetch).toHaveBeenCalledTimes(2);
		expect(result).toMatchObject({ releasesSeen: PAGE_SIZE, releasesNew: PAGE_SIZE });
		expect(remembered().a).toHaveLength(PAGE_SIZE);
	});

	it('goes on to the next page until it finds a release it knows', async () => {
		published = { a: numbered(3, 1) };
		await sync();
		mocks.fetch.mockClear();
		published = { a: numbered(8, 1) };

		const result = await sync();

		expect(mocks.fetch.mock.calls).toEqual([[], [{ indexerIds: ['a'], offset: 3 }]]);
		expect(result.releasesNew).toBe(5);
	});

	it('goes on when a release moved to the next page meanwhile', async () => {
		published = { a: numbered(3, 1) };
		await sync();
		mocks.fetch.mockClear();
		const first = numbered(9, 7);
		published = { a: [...first, first[2], ...numbered(6, 1)] };

		const result = await sync();

		expect(mocks.fetch).toHaveBeenCalledTimes(3);
		expect(result.releasesNew).toBe(6);
	});

	it('stops where the list ends', async () => {
		published = { a: numbered(3, 1) };
		await sync();
		mocks.fetch.mockClear();
		// The releases of the first run are gone from the list.
		published = { a: numbered(7, 4) };

		const result = await sync();

		expect(mocks.fetch.mock.calls.map(([options]) => options?.offset)).toEqual([undefined, 3, 4]);
		expect(result.releasesNew).toBe(4);
	});

	it('gives up after some pages', async () => {
		published = { a: numbered(3, 1) };
		await sync();
		mocks.fetch.mockClear();
		published = { a: numbered(90, 1) };

		const result = await sync();

		expect(mocks.fetch).toHaveBeenCalledTimes(MAX_PAGES_PER_INDEXER);
		expect(result.releasesNew).toBe(MAX_PAGES_PER_INDEXER * PAGE_SIZE);
	});

	it('remembers a limited number of releases, the newest ones', async () => {
		testDb.db
			.insert(monitoringSettings)
			.values({
				key: 'release_feed_seen_a',
				value: JSON.stringify(
					Array.from({ length: MAX_SEEN_RELEASES }, (_, i) => fingerprint(`old-${i}`))
				)
			})
			.run();
		published = { a: [release('Newest.2020-GRP'), release('Older.2020-GRP', { guid: 'old-0' })] };

		await sync();

		expect(remembered().a).toHaveLength(MAX_SEEN_RELEASES);
		expect(remembered().a.slice(0, 3)).toEqual(
			['Newest.2020-GRP', 'old-0', 'old-1'].map(fingerprint)
		);
	});

	it('keeps what it knows of a failing indexer and goes on with the others', async () => {
		seedMovie();
		published = { a: numbered(2, 1), b: numbered(2, 1) };
		await sync();
		const before = remembered();
		published = { a: new Error('down'), b: [release('Test.Movie.2020.1080p.WEB-DL-GRP')] };

		const result = await sync();

		expect(result).toMatchObject({ indexersAsked: 2, indexersFailed: 1 });
		expect(remembered().a).toEqual(before.a);
		expect(candidates()).toEqual({ 'movie-1': ['Test.Movie.2020.1080p.WEB-DL-GRP'] });
	});

	it('does not try a further page that fails again in every run', async () => {
		published = { a: numbered(3, 1) };
		await sync();
		published = { a: numbered(9, 1) };
		failingFromOffset = 3;

		expect(await sync()).toMatchObject({ releasesNew: 3, indexersAsked: 1, indexersFailed: 0 });
		mocks.fetch.mockClear();

		expect(await sync()).toMatchObject({ releasesNew: 0 });
		expect(mocks.fetch).toHaveBeenCalledOnce();
	});

	it('takes an indexer that has gone into back-off for a page that failed', async () => {
		published = { a: numbered(3, 1) };
		await sync();
		published = { a: numbered(9, 1) };
		const [firstPage] = await mocks.fetch();
		mocks.fetch.mockResolvedValueOnce([firstPage]).mockResolvedValueOnce([]);

		expect(await sync()).toMatchObject({ releasesNew: 3, indexersFailed: 0 });
		expect(remembered().a).toHaveLength(6);
	});

	it('goes on after a page that is shorter than asked for', async () => {
		published = { a: numbered(2, 1) };
		await sync();
		mocks.fetch.mockClear();
		const releases = numbered(6, 1);
		const page = (results: ReleaseResult[]) => [
			{ indexerId: 'a', indexerName: 'a', results, searchTimeMs: 1 }
		];
		mocks.fetch.mockResolvedValueOnce(page(releases.slice(0, 1)));
		mocks.fetch.mockResolvedValueOnce(page(releases.slice(1, 4)));
		mocks.fetch.mockResolvedValueOnce(page(releases.slice(4)));

		expect(await sync()).toMatchObject({ releasesNew: 4 });
		expect(mocks.fetch).toHaveBeenCalledTimes(3);
	});

	it('reads a release twice rather than skip one when it is not told of an entry it could not read', async () => {
		published = { a: numbered(2, 1) };
		await sync();
		mocks.fetch.mockClear();
		// What the indexer has, newest first; the second entry is lost when its answer is read.
		const unreadable = release('unreadable');
		const [newest, ...older] = numbered(9, 1);
		const listed = [newest, unreadable, ...older];
		mocks.fetch.mockImplementation(async ({ offset = 0 }: NewestReleasesOptions = {}) => [
			{
				indexerId: 'a',
				indexerName: 'a',
				results: listed.slice(offset, offset + PAGE_SIZE).filter((entry) => entry !== unreadable),
				searchTimeMs: 1
			}
		]);

		expect(await sync()).toMatchObject({ releasesNew: 7, indexersFailed: 0 });
		// The second page begins at 2, not at 3: it repeats a release, and none is left out.
		expect(mocks.fetch.mock.calls.map(([options]) => options?.offset)).toEqual([
			undefined,
			2,
			5,
			8
		]);
		expect(remembered().a).toEqual(numbered(9, 1).map(({ guid }) => fingerprint(guid)));
	});

	describe('with entries in a listing that cannot be read', () => {
		/**
		 * What the indexer has, newest first; null stands for an entry that cannot be read.
		 * `counted`: each answer tells how many entries it held.
		 */
		function listed(entries: (ReleaseResult | null)[], counted = true) {
			mocks.fetch.mockImplementation(async ({ offset = 0 }: NewestReleasesOptions = {}) => {
				const page = entries.slice(offset, offset + PAGE_SIZE);
				return [
					{
						indexerId: 'a',
						indexerName: 'a',
						results: page.filter((entry) => entry !== null),
						...(counted && { entries: page.length }),
						searchTimeMs: 1
					}
				];
			});
		}
		const offsets = () => mocks.fetch.mock.calls.map(([options]) => options?.offset);

		beforeEach(async () => {
			published = { a: numbered(2, 1) };
			await sync();
			mocks.fetch.mockClear();
		});

		it('reads on behind them', async () => {
			const [first, second, third] = numbered(5, 3);
			listed([first, null, second, null, null, third, ...numbered(2, 1)]);

			expect(await sync()).toMatchObject({ releasesSeen: 5, releasesNew: 3, indexersFailed: 0 });
			// Each page begins behind the entries of the one before it, read or not.
			expect(offsets()).toEqual([undefined, 3, 6]);
			expect(remembered().a).toContain(fingerprint(third.guid));
		});

		it('reads on past a page on which none can be read', async () => {
			const [first, second, third] = numbered(5, 3);
			listed([first, null, second, null, null, null, third, ...numbered(2, 1)]);

			expect(await sync()).toMatchObject({ releasesNew: 3, indexersFailed: 0 });
			expect(offsets()).toEqual([undefined, 3, 6]);
			expect(remembered().a).toContain(fingerprint(third.guid));
		});

		it('reads on past a first page on which none can be read', async () => {
			const [first] = numbered(3, 3);
			listed([null, null, null, first, ...numbered(2, 1)]);

			expect(await sync()).toMatchObject({ releasesNew: 1, indexersFailed: 0 });
			expect(offsets()).toEqual([undefined, 3]);
		});

		it('gives up after some pages on which none can be read', async () => {
			const [first, second] = numbered(4, 3);
			const unreadable = Array<null>(PAGE_SIZE * MAX_PAGES_PER_INDEXER).fill(null);
			listed([first, ...unreadable, second, ...numbered(2, 1)]);

			expect(await sync()).toMatchObject({ releasesNew: 1, indexersFailed: 0 });
			expect(offsets()).toEqual([undefined, 3, 6, 9, 12]);
		});

		describe('when it is not told how many entries an answer held', () => {
			it('reads on after a page that only repeats a release', async () => {
				const [first, second, third] = numbered(5, 3);
				listed([first, null, second, null, null, third, ...numbered(2, 1)], false);

				expect(await sync()).toMatchObject({ releasesNew: 3, indexersFailed: 0 });
				// The second page holds the last release of the first one and nothing else.
				expect(offsets()).toEqual([undefined, 2, 3, 4]);
				expect(remembered().a).toContain(fingerprint(third.guid));
			});

			it('reads on after a page that begins like the one before it and holds more', async () => {
				const [first, second, third] = numbered(5, 3);
				listed([null, null, first, second, third, ...numbered(2, 1)], false);

				expect(await sync()).toMatchObject({ releasesNew: 3, indexersFailed: 0 });
				expect(offsets()).toEqual([undefined, 1, 3]);
			});

			it('gives up after some pages when they only repeat releases', async () => {
				const [first, second] = numbered(4, 3);
				// Every page differs from the one before it, and none brings a release after the first.
				mocks.fetch.mockImplementation(async () => [
					{
						indexerId: 'a',
						indexerName: 'a',
						results: mocks.fetch.mock.calls.length % 2 === 1 ? [first, second] : [second],
						searchTimeMs: 1
					}
				]);

				expect(await sync()).toMatchObject({ releasesNew: 2, indexersFailed: 0 });
				expect(mocks.fetch).toHaveBeenCalledTimes(MAX_PAGES_PER_INDEXER);
			});
		});
	});

	it('stops when an indexer ignores the offset', async () => {
		published = { a: numbered(3, 1) };
		await sync();
		mocks.fetch.mockClear();
		const results = numbered(9, 7);
		mocks.fetch.mockResolvedValue([{ indexerId: 'a', indexerName: 'a', results, searchTimeMs: 1 }]);

		expect(await sync()).toMatchObject({ releasesNew: 3 });
		expect(mocks.fetch).toHaveBeenCalledTimes(2);
	});

	it('is not stopped by an old release that is pinned to the top', async () => {
		const pinned = release('Pinned.2020-GRP');
		published = { a: [pinned, ...numbered(2, 1)] };
		await sync();
		published = { a: [pinned, ...numbered(6, 1)] };

		expect(await sync()).toMatchObject({ releasesNew: 4 });
	});

	it('stores no GUID, which can be a download URL with an API key', async () => {
		const guid = 'https://example.test/get/1?apikey=secret-key';
		published = { a: [release('Unknown.Thing.2020-GRP', { guid })] };

		await sync();

		const stored = JSON.stringify(testDb.db.select().from(monitoringSettings).all());
		expect(remembered().a).toHaveLength(1);
		expect(stored).not.toMatch(/secret-key|example/);
	});

	it('forgets an indexer that was removed, but not other settings', async () => {
		published = { a: numbered(1, 1), b: numbered(1, 1) };
		await sync();
		await setAutoSearchGloballyPaused(false);
		published = { b: published.b };

		await sync();

		expect(Object.keys(remembered())).toEqual(['b']);
		expect(testDb.db.select().from(monitoringSettings).all()).toHaveLength(2);
	});

	it('looks at the releases again when their evaluation was cut short', async () => {
		seedMovie();
		published = { a: [release('Test.Movie.2020.1080p.WEB-DL-GRP')] };
		mocks.grab.mockRejectedValueOnce(new Error('cancelled'));
		await expect(sync()).rejects.toThrow('cancelled');
		expect(remembered()).toEqual({});

		expect((await sync()).releasesMatched).toBe(1);
	});

	it.each<[string, Partial<SearchResults>]>([
		['automatic search was paused meanwhile', { paused: true }],
		['an import began meanwhile', { waitingForImport: true }],
		['the run was cancelled meanwhile', { cancelled: true }]
	])('looks at the releases again when %s', async (_why, stopped) => {
		seedMovie();
		published = { a: [release('Test.Movie.2020.1080p.WEB-DL-GRP')] };
		mocks.grab.mockResolvedValueOnce({ ...searchResults([]), ...stopped });

		expect((await sync()).waitingForImport).toBe(stopped.waitingForImport);
		expect(remembered()).toEqual({});

		expect((await sync()).releasesMatched).toBe(1);
		expect(remembered().a).toHaveLength(1);
	});

	it.each([
		{ on: ['upgrade', 'cutoffUnmet'], upgrades: 'all' },
		{ on: ['cutoffUnmet'], upgrades: 'cutoffUnmet' },
		{ on: [], upgrades: 'none' }
	])('upgrades like the enabled tasks: $on', async ({ on, upgrades }) => {
		seedMovie();
		published = { a: [release('Test.Movie.2020.1080p.WEB-DL-GRP')] };
		for (const task of ['upgrade', 'cutoffUnmet']) {
			await taskSettingsService.setTaskEnabled(task, on.includes(task));
		}

		await sync();

		expect(mocks.grab.mock.calls[0][1]).toMatchObject({ upgrades });
	});

	it('asks nobody while automatic search is paused or imported files wait', async () => {
		published = { a: numbered(1, 1) };
		await setAutoSearchGloballyPaused(true);
		await sync();
		await setAutoSearchGloballyPaused(false);
		mocks.importsWaiting.mockResolvedValue(true);

		expect((await sync()).waitingForImport).toBe(true);
		expect(mocks.fetch).not.toHaveBeenCalled();
	});
});

describe('matching releases to the library', () => {
	const MOVIE = '1080p.WEB-DL.H264-GRP';

	beforeEach(() => {
		seedMovie();
		seedSeries();
		seedAlternateTitle('movie', 'movie-1', 'La Película de Prueba');
		seedAlternateTitle('series', 'series-1', 'Testserie');
	});

	it.each<[string, string, Partial<ReleaseResult>, string]>([
		['title and year', `The.Test.Movie.2020.${MOVIE}`, {}, 'movie-1'],
		['title and the year after', `Test.Movie.2021.${MOVIE}`, {}, 'movie-1'],
		['original title', `Der.Testfilm.2020.German.${MOVIE}`, {}, 'movie-1'],
		['alternate title', `La.Pelicula.de.Prueba.2020.${MOVIE}`, {}, 'movie-1'],
		['IMDb ID in another notation', `Else.${MOVIE}`, { imdbId: '11' }, 'movie-1'],
		[
			'title when an ID is only zeros',
			`Test.Movie.2020.${MOVIE}`,
			{ imdbId: 'tt0000000' },
			'movie-1'
		],
		[
			'title when the item lacks that ID',
			`Test.Show.S01E02.${MOVIE}`,
			{ imdbId: 'tt5' },
			'series-1'
		],
		['IMDb ID', `Something.Else.${MOVIE}`, { imdbId: 'tt0000011' }, 'movie-1'],
		['TMDB ID', `Something.Else.${MOVIE}`, { tmdbId: 11 }, 'movie-1'],
		['title of a series', `Test.Show.S01E02.${MOVIE}`, {}, 'series-1'],
		['later year of a series', `Test.Show.2019.S05.${MOVIE}`, {}, 'series-1'],
		['alternate title of a series', `Testserie.S01E02.${MOVIE}`, {}, 'series-1'],
		['TVDB ID', `Something.Else.S01E02.${MOVIE}`, { tvdbId: 222 }, 'series-1']
	])('matches by %s', async (_how, title, overrides, id) => {
		published = { a: [release(title, overrides)] };

		await sync();

		expect(candidates()).toEqual({ [id]: [title] });
	});

	it.each<[string, string, Partial<ReleaseResult>]>([
		['a title that is one letter off', `Test.Movies.2020.${MOVIE}`, {}],
		['a series title that is one letter off', `Test.Shows.S01E02.${MOVIE}`, {}],
		['a movie without a year or an ID', `Test.Movie.${MOVIE}`, {}],
		['a movie two years off', `Test.Movie.2022.${MOVIE}`, {}],
		['an episode with the title of a movie', `Test.Movie.2020.S01E02.${MOVIE}`, {}],
		['an episode with the ID of a movie', `Else.S01E02.${MOVIE}`, { imdbId: 'tt0000011' }],
		['a remake of a series by its TVDB ID', `Test.Show.S01E02.${MOVIE}`, { tvdbId: 999 }],
		['a remake of a movie by its IMDb ID', `Test.Movie.2020.${MOVIE}`, { imdbId: 'tt0000999' }],
		['a remake of a movie by its TMDB ID', `Test.Movie.2020.${MOVIE}`, { tmdbId: 999 }],
		['a movie with the title of a series', `Test.Show.2015.${MOVIE}`, {}],
		['a movie with the TMDB ID of a series', `Else.2015.${MOVIE}`, { tmdbId: 22 }]
	])('does not match %s', async (_what, title, overrides) => {
		published = { a: [release(title, overrides)] };

		const result = await sync();

		expect(result).toMatchObject({ releasesNew: 1, releasesMatched: 0 });
		expect(mocks.grab).not.toHaveBeenCalled();
		expect(testDb.db.select().from(monitoringHistory).all()).toEqual([]);
	});

	describe('with IDs that do not agree', () => {
		beforeEach(() => {
			seedMovie({
				id: 'movie-2',
				tmdbId: 12,
				imdbId: 'tt0000012',
				title: 'Other Movie',
				originalTitle: null,
				path: 'Other Movie (2020)'
			});
			seedSeries({
				id: 'series-2',
				tmdbId: 23,
				tvdbId: 223,
				imdbId: 'tt0000023',
				title: 'Other Show',
				path: 'Other Show'
			});
		});

		it.each<[string, string, Partial<ReleaseResult>]>([
			[
				'the TMDB ID of one movie and the IMDb ID of another',
				`Something.Else.${MOVIE}`,
				{ tmdbId: 11, imdbId: 'tt0000012' }
			],
			[
				'the TMDB ID of a movie and an IMDb ID that is not its own',
				`Something.Else.${MOVIE}`,
				{ tmdbId: 11, imdbId: 'tt0000999' }
			],
			[
				'the title of a movie and the IDs of two others',
				`Test.Movie.2020.${MOVIE}`,
				{ tmdbId: 12, imdbId: 'tt0000999' }
			],
			[
				'the TVDB ID of one series and the IMDb ID of another',
				`Something.Else.S01E02.${MOVIE}`,
				{ tvdbId: 222, imdbId: 'tt0000023' }
			],
			[
				'the TVDB ID of one series and the TMDB ID of another',
				`Something.Else.S01E02.${MOVIE}`,
				{ categories: [5040], tvdbId: 222, tmdbId: 23 }
			],
			[
				'the title and TVDB ID of one series and the IMDb ID of another',
				`Test.Show.S01E02.${MOVIE}`,
				{ tvdbId: 222, imdbId: 'tt0000023' }
			],
			[
				'the TMDB and TVDB ID of one series and the IMDb ID of another',
				`Something.Else.S01E02.${MOVIE}`,
				{ categories: [5040], tmdbId: 22, tvdbId: 222, imdbId: 'tt0000023' }
			],
			[
				'the title and year of a movie when the TMDB ID is not its own, with a TVDB ID',
				`Test.Movie.2020.${MOVIE}`,
				{ categories: [], tmdbId: 999, tvdbId: 900 }
			],
			[
				'the title of a series when the TMDB ID is not its own, filed under movies',
				`Test.Show.S01E02.${MOVIE}`,
				{ categories: [2040], tmdbId: 99 }
			]
		])('matches nothing by %s', async (_what, title, overrides) => {
			published = { a: [release(title, overrides)] };

			const result = await sync();

			expect(result).toMatchObject({ releasesNew: 1, releasesMatched: 0 });
			expect(mocks.grab).not.toHaveBeenCalled();
		});

		it('matches nothing by a title when an ID names another item that a further ID rules out', async () => {
			seedSeries({ id: 'series-3', tmdbId: 24, tvdbId: null, title: 'Third Show', path: 'Third' });
			published = {
				a: [
					release(`Third.Show.S01E02.${MOVIE}`, {
						categories: [5040],
						imdbId: 'tt0000023',
						tvdbId: 999
					})
				]
			};

			const result = await sync();

			expect(result).toMatchObject({ releasesNew: 1, releasesMatched: 0 });
			expect(mocks.grab).not.toHaveBeenCalled();
		});

		it.each<[string, string, Partial<ReleaseResult>, string]>([
			[
				'two IDs of the same movie',
				`Something.Else.${MOVIE}`,
				{ tmdbId: 12, imdbId: 'tt0000012' },
				'movie-2'
			],
			[
				'an ID, with another one the item has none of',
				`Something.Else.S01E02.${MOVIE}`,
				{ tvdbId: 222, imdbId: 'tt0000005' },
				'series-1'
			]
		])('still matches by %s', async (_how, title, overrides, id) => {
			published = { a: [release(title, overrides)] };

			await sync();

			expect(candidates()).toEqual({ [id]: [title] });
		});
	});

	describe('with a TMDB number that a movie and a series share', () => {
		const PACK = `Test.Show.Complete.${MOVIE}`;
		const EPISODE = `Something.Else.S01E02.${MOVIE}`;

		beforeEach(() => {
			// TMDB numbers movies and series apart: 22 is also the seeded series, 11 the seeded movie.
			seedMovie({
				id: 'movie-2',
				tmdbId: 22,
				imdbId: 'tt0000012',
				title: 'Other Movie',
				originalTitle: null,
				path: 'Other Movie (2020)'
			});
			seedSeries({ id: 'series-2', tmdbId: 11, tvdbId: 223, title: 'Other Show', path: 'Other' });
		});

		it.each<[string, string, Partial<ReleaseResult>]>([
			[
				'a pack of a series, filed under TV and with a TVDB ID, for the movie',
				PACK,
				{ categories: [5040], tmdbId: 22, tvdbId: 222 }
			],
			[
				'a pack of a series that is filed under TV for the movie',
				PACK,
				{ categories: [5040], tmdbId: 22 }
			],
			[
				'a pack of a series that has a TVDB ID for the movie',
				PACK,
				{ categories: [], tmdbId: 22, tvdbId: 222 }
			],
			[
				'a movie that is named like an episode and filed under movies for the series',
				EPISODE,
				{ categories: [2040], tmdbId: 11 }
			]
		])('does not take %s', async (_what, title, overrides) => {
			published = { a: [release(title, overrides)] };

			const result = await sync();

			expect(result).toMatchObject({ releasesNew: 1, releasesMatched: 0 });
			expect(mocks.grab).not.toHaveBeenCalled();
		});

		it.each<[string, string, Partial<ReleaseResult>, string]>([
			['a movie filed under movies', `Something.Else.${MOVIE}`, { tmdbId: 22 }, 'movie-2'],
			[
				'a movie filed under both',
				`Something.Else.${MOVIE}`,
				{ categories: [2040, 5040], tmdbId: 22 },
				'movie-2'
			],
			[
				'a movie filed under movies that has a TVDB ID',
				`Something.Else.${MOVIE}`,
				{ categories: [2040], tmdbId: 22, tvdbId: 900 },
				'movie-2'
			],
			[
				'a movie filed under neither',
				`Something.Else.${MOVIE}`,
				{ categories: [8000], tmdbId: 22 },
				'movie-2'
			],
			[
				'a movie that is not filed',
				`Something.Else.${MOVIE}`,
				{ categories: [], tmdbId: 22 },
				'movie-2'
			],
			[
				'a movie without a list of categories',
				`Something.Else.${MOVIE}`,
				{ categories: undefined, tmdbId: 22 },
				'movie-2'
			],
			['an episode filed under TV', EPISODE, { categories: [5040], tmdbId: 22 }, 'series-1'],
			[
				'an episode filed under both',
				EPISODE,
				{ categories: [2040, 5040], tmdbId: 11 },
				'series-2'
			],
			['an episode that is not filed', EPISODE, { categories: [], tmdbId: 11 }, 'series-2']
		])('matches %s by its TMDB ID', async (_what, title, overrides, id) => {
			published = { a: [release(title, overrides)] };

			await sync();

			expect(candidates()).toEqual({ [id]: [title] });
		});

		it.each<[string, string, Partial<ReleaseResult>, string]>([
			[
				'a movie filed under TV by its IMDb ID',
				`Something.Else.${MOVIE}`,
				{ categories: [5080], tmdbId: 11, imdbId: 'tt0000011' },
				'movie-1'
			],
			[
				'a movie filed under TV by its title and year',
				`Test.Movie.2020.${MOVIE}`,
				{ categories: [5080], tmdbId: 11 },
				'movie-1'
			],
			[
				'a movie filed under TV by its IMDb ID, whatever its TMDB ID says',
				`Something.Else.${MOVIE}`,
				{ categories: [5080], tmdbId: 999, imdbId: 'tt0000011' },
				'movie-1'
			],
			[
				'an episode filed under movies by its TVDB ID, whatever its TMDB ID says',
				EPISODE,
				{ categories: [2040], tmdbId: 999, tvdbId: 222 },
				'series-1'
			],
			[
				'an episode filed under movies by its TVDB ID',
				EPISODE,
				{ categories: [2040], tmdbId: 22, tvdbId: 222 },
				'series-1'
			],
			[
				'an episode filed under movies by its title',
				`Test.Show.S01E02.${MOVIE}`,
				{ categories: [2040], tmdbId: 22 },
				'series-1'
			]
		])('matches %s', async (_what, title, overrides, id) => {
			published = { a: [release(title, overrides)] };

			await sync();

			expect(candidates()).toEqual({ [id]: [title] });
		});
	});

	it('does not match what is not monitored', async () => {
		testDb.db.update(movies).set({ monitored: false }).run();
		published = { a: [release(`Test.Movie.2020.${MOVIE}`)] };

		await sync();

		expect(mocks.grab).not.toHaveBeenCalled();
	});
});

const GRABBED_MOVIE: ItemSearchResult = {
	itemId: 'movie-1',
	itemType: 'movie',
	title: '',
	searched: true,
	releasesFound: 1,
	grabbed: true
};

describe('executeReleaseFeedSyncTask', () => {
	it('reports the run and records only what was grabbed or went wrong', async () => {
		seedMovie();
		seedSeries();
		testDb.db
			.insert(seasons)
			.values({ id: 'season-1', seriesId: 'series-1', seasonNumber: 1 })
			.run();
		testDb.db
			.insert(episodes)
			.values({
				id: 'episode-1',
				seriesId: 'series-1',
				seasonId: 'season-1',
				seasonNumber: 1,
				episodeNumber: 1
			})
			.run();
		const item = { title: '', searched: true, releasesFound: 1, grabbed: false };
		const episode = { ...item, itemId: 'episode-1', itemType: 'episode' as const };
		mocks.grab.mockResolvedValue(
			searchResults([
				{
					...item,
					itemId: 'movie-1',
					itemType: 'movie',
					grabbed: true,
					grabbedRelease: 'R',
					isUpgrade: true
				},
				{ ...episode, notGrabbedReason: 'Not better' },
				{ ...episode, error: 'No download client' },
				{ ...episode, grabbed: true, grabbedRelease: 'P', seasonNumber: 1 }
			])
		);
		published = { a: [release('Test.Movie.2020.1080p.WEB-DL-GRP'), ...numbered(1, 1)] };

		const result = await executeReleaseFeedSyncTask(null);

		expect(result).toMatchObject({
			taskType: 'releaseFeedSync',
			itemsProcessed: 4,
			itemsGrabbed: 2,
			errors: 1,
			details: {
				indexersAsked: 1,
				indexersFailed: 0,
				releasesSeen: 2,
				releasesNew: 2,
				releasesMatched: 1
			}
		});
		const rows = testDb.db.select().from(monitoringHistory).all();
		expect(rows).toHaveLength(3);
		expect(rows).toMatchObject([
			{ movieId: 'movie-1', status: 'grabbed', isUpgrade: true, seriesId: null },
			{ episodeId: 'episode-1', seriesId: 'series-1', status: 'error', isUpgrade: false },
			{ episodeId: null, seriesId: 'series-1', seasonNumber: 1, status: 'grabbed' }
		]);
	});

	it.each<Partial<SearchResults>>([{ paused: true }, { waitingForImport: true }])(
		'records what was grabbed before the run stopped: %o',
		async (stopped) => {
			seedMovie();
			mocks.grab.mockResolvedValue({ ...searchResults([GRABBED_MOVIE]), ...stopped });
			published = { a: [release('Test.Movie.2020.1080p.WEB-DL-GRP')] };

			const result = await executeReleaseFeedSyncTask(null);

			expect(result.itemsGrabbed).toBe(1);
			expect(testDb.db.select().from(monitoringHistory).all()).toMatchObject([
				{ movieId: 'movie-1', status: 'grabbed' }
			]);
			expect(remembered()).toEqual({});
		}
	);

	it('records what was grabbed before a cancel, and ends as cancelled', async () => {
		seedMovie();
		mocks.grab.mockResolvedValue({ ...searchResults([GRABBED_MOVIE]), cancelled: true });
		published = { a: [release('Test.Movie.2020.1080p.WEB-DL-GRP')] };

		await expect(executeReleaseFeedSyncTask(null)).rejects.toThrow(/cancel/i);

		expect(testDb.db.select().from(monitoringHistory).all()).toMatchObject([
			{ movieId: 'movie-1', status: 'grabbed' }
		]);
		expect(remembered()).toEqual({});
	});

	it('records a movie alone', async () => {
		seedMovie();
		mocks.grab.mockResolvedValue(
			searchResults([
				{
					itemId: 'movie-1',
					itemType: 'movie',
					title: '',
					searched: true,
					releasesFound: 1,
					grabbed: true
				}
			])
		);
		published = { a: [release('Test.Movie.2020.1080p.WEB-DL-GRP')] };

		await executeReleaseFeedSyncTask(null);

		expect(testDb.db.select().from(monitoringHistory).all()).toHaveLength(1);
	});
});
