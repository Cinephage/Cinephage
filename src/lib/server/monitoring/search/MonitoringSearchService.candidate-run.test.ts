/**
 * Searches that run on releases which were fetched before, as the release feed
 * does: no indexer is asked, and every rule of a search still decides.
 *
 * Real in-memory DB, specifications, scoring and search filters; only the
 * indexer itself and the grab are mocked.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestDb, destroyTestDb, type TestDatabase } from '../../../../test/db-helper.js';
import { createMockIndexer } from '../../../../test/fixtures/indexers.js';
import { createGrabResponse } from '../../../../test/fixtures/releases.js';
import {
	episodeFiles,
	episodes,
	monitoringSettings,
	movieFiles,
	movies,
	rootFolders,
	scoringProfiles,
	seasons,
	series
} from '#lib/server/db/schema.js';
import type { IIndexer, ReleaseResult, SearchCriteria } from '#lib/server/indexers/types/index.js';
import type { SearchOrchestratorOptions } from '#lib/server/indexers/search/SearchOrchestrator.js';
import type { GrabRequest } from '#lib/server/downloads/grab-types.js';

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
	searchEnhanced: vi.fn(),
	grab: vi.fn(),
	importsWaiting: vi.fn()
}));

vi.mock('#lib/server/indexers/IndexerManager.js', () => ({
	getIndexerManager: vi.fn(async () => ({ searchEnhanced: mocks.searchEnhanced }))
}));
vi.mock('#lib/server/indexers/status/index.js', () => ({
	getPersistentStatusTracker: () => ({
		getStatusSync: () => ({ isEnabled: true, priority: 1 }),
		canUse: () => true,
		recordSuccess: vi.fn(),
		recordFailure: vi.fn()
	})
}));
vi.mock('#lib/server/tmdb.js', () => ({
	tmdb: { getMovieExternalIds: async () => ({}), getTvExternalIds: async () => ({}) }
}));
vi.mock('#lib/server/downloads/GrabService.js', () => ({ grabService: { grab: mocks.grab } }));
vi.mock('#lib/server/arr-import/imported-files.js', () => ({
	importedFiles: { areWaiting: mocks.importsWaiting }
}));

const { MonitoringSearchService } = await import('./MonitoringSearchService.js');
const { setAutoSearchGloballyPaused } = await import('../global-search-pause.js');
const { SearchOrchestrator } = await import('#lib/server/indexers/search/SearchOrchestrator.js');

const PROFILE_ID = 'profile-feed';
const LONG_AGO = '2020-01-01';
const JUST_NOW = new Date().toISOString();

/** Asked by every search outside a candidate run. */
const indexerSearch = vi.fn(async (_criteria: SearchCriteria): Promise<ReleaseResult[]> => []);
const indexer = createMockIndexer({
	id: 'indexer-1',
	name: 'Test Indexer',
	capabilities: {
		search: { available: true, supportedParams: ['q'] },
		movieSearch: { available: true, supportedParams: ['q'] },
		tvSearch: { available: true, supportedParams: ['q', 'season', 'ep'] },
		categories: new Map([
			[2000, 'Movies'],
			[5000, 'TV']
		])
	},
	search: indexerSearch as unknown as (...args: unknown[]) => unknown
}) as unknown as IIndexer;

function release(title: string, size = 3_000_000_000): ReleaseResult {
	return {
		guid: title,
		title,
		downloadUrl: `https://example.test/${title}`,
		publishDate: new Date(),
		size,
		seeders: 50,
		indexerId: 'indexer-1',
		indexerName: 'Test Indexer',
		protocol: 'torrent',
		categories: [/S\d\d/.test(title) ? 5040 : 2040]
	};
}

function seedMovie(overrides: Partial<typeof movies.$inferInsert> = {}, fileName?: string) {
	const id = overrides.id ?? 'movie-1';
	testDb.db
		.insert(movies)
		.values({
			id,
			tmdbId: 1,
			title: 'Test Movie',
			year: 2020,
			path: 'Test Movie (2020)',
			rootFolderId: 'rf-movies',
			scoringProfileId: PROFILE_ID,
			monitored: true,
			hasFile: fileName !== undefined,
			minimumAvailability: 'released',
			releaseDate: LONG_AGO,
			digitalReleaseDate: LONG_AGO,
			...overrides
		})
		.run();
	if (!fileName) return;
	testDb.db
		.insert(movieFiles)
		.values({
			movieId: id,
			relativePath: `${fileName}.mkv`,
			sceneName: fileName,
			quality: {
				resolution: /\d+p/.exec(fileName)?.[0],
				source: fileName.includes('HDTV') ? 'hdtv' : 'webdl',
				codec: 'h264'
			},
			size: 3_000_000_000
		})
		.run();
}

type EpisodeSeed = Partial<typeof episodes.$inferInsert> & { episodeNumber: number };

function seedSeries(
	rows: EpisodeSeed[],
	overrides: Partial<typeof series.$inferInsert> = {},
	id = 'series-1'
) {
	testDb.db
		.insert(series)
		.values({
			id,
			tmdbId: 2,
			title: 'Test Show',
			path: 'Test Show',
			rootFolderId: 'rf-tv',
			scoringProfileId: PROFILE_ID,
			monitored: true,
			...overrides
		})
		.run();
	const seasonNumbers = new Set(rows.map((row) => row.seasonNumber ?? 1));
	for (const seasonNumber of seasonNumbers) {
		testDb.db
			.insert(seasons)
			.values({ id: `${id}-s${seasonNumber}`, seriesId: id, seasonNumber, monitored: true })
			.run();
	}
	for (const row of rows) {
		const seasonNumber = row.seasonNumber ?? 1;
		const episodeId = `${id}-s${seasonNumber}e${row.episodeNumber}`;
		testDb.db
			.insert(episodes)
			.values({
				id: episodeId,
				seriesId: id,
				seasonId: `${id}-s${seasonNumber}`,
				seasonNumber,
				airDate: LONG_AGO,
				monitored: true,
				hasFile: false,
				...row
			})
			.run();
		if (!row.hasFile) continue;
		testDb.db
			.insert(episodeFiles)
			.values({
				seriesId: id,
				seasonNumber,
				episodeIds: [episodeId],
				relativePath: `Season ${seasonNumber}/${episodeId}.mkv`,
				sceneName: `Test.Show.S01E0${row.episodeNumber}.720p.HDTV.h264-OLD`,
				quality: { resolution: '720p', source: 'hdtv', codec: 'h264' },
				size: 1_000_000_000
			})
			.run();
	}
}

const service = new MonitoringSearchService();

function runMovie(...titles: string[]) {
	return service.grabFromCandidates({
		movies: new Map([['movie-1', titles.map((title) => release(title))]]),
		series: new Map()
	});
}

function runSeries(...titles: string[]) {
	return service.grabFromCandidates({
		movies: new Map(),
		series: new Map([['series-1', titles.map((title) => release(title))]])
	});
}

const grabs = () =>
	(mocks.grab.mock.calls as [GrabRequest][]).map(([request]) => ({
		title: request.release.title,
		episodeIds: 'episodeIds' in request.target ? request.target.episodeIds : undefined
	}));
const grabbedTitles = () => grabs().map(({ title }) => title);

beforeAll(() => {
	testDb.db
		.insert(scoringProfiles)
		.values({
			id: PROFILE_ID,
			name: 'Feed',
			upgradesAllowed: true,
			minScore: 0,
			minScoreIncrement: 0,
			formatScores: {
				'resolution-1080p': 1000,
				'resolution-720p': 500,
				'source-webdl': 300,
				'source-hdtv': 100
			}
		})
		.run();
	testDb.db
		.insert(rootFolders)
		.values([
			{ id: 'rf-movies', name: 'Movies', path: '/movies', mediaType: 'movie' },
			{ id: 'rf-tv', name: 'TV', path: '/tv', mediaType: 'tv' }
		])
		.run();
});

afterAll(() => destroyTestDb(testDb));

beforeEach(() => {
	for (const table of [
		episodeFiles,
		episodes,
		seasons,
		series,
		movieFiles,
		movies,
		monitoringSettings
	]) {
		testDb.db.delete(table).run();
	}
	vi.clearAllMocks();
	const orchestrator = new SearchOrchestrator();
	mocks.searchEnhanced.mockImplementation(
		(criteria: SearchCriteria, options: SearchOrchestratorOptions) =>
			orchestrator.searchEnhanced([indexer], criteria, options)
	);
	mocks.grab.mockResolvedValue(createGrabResponse());
	mocks.importsWaiting.mockResolvedValue(false);
});

describe('grabFromCandidates for movies', () => {
	const RELEASE = 'Test.Movie.2020.1080p.WEB-DL.H264-GRP';

	it('grabs a missing movie although its cooldown has not passed, without a search', async () => {
		seedMovie({ lastSearchTime: JUST_NOW });

		const result = await runMovie(RELEASE);

		expect(grabbedTitles()).toEqual([RELEASE]);
		expect(result).toMatchObject({
			items: [{ itemId: 'movie-1', grabbed: true, isUpgrade: false }]
		});
		expect(indexerSearch).not.toHaveBeenCalled();
	});

	it('leaves the time of the last search alone', async () => {
		seedMovie();

		await runMovie(RELEASE);

		expect(testDb.db.select().from(movies).get()?.lastSearchTime).toBeNull();
	});

	it.each<[string, Partial<typeof movies.$inferInsert>]>([
		['is not monitored', { monitored: false }],
		['is paused', { autoSearchPaused: true }],
		['is not available yet', { digitalReleaseDate: '2999-01-01', releaseDate: '2999-01-01' }],
		['keeps failing', { consecutiveFailureCount: 5 }]
	])('grabs nothing for a movie that %s', async (_reason, overrides) => {
		seedMovie(overrides);

		await runMovie(RELEASE);

		expect(mocks.grab).not.toHaveBeenCalled();
	});

	it('grabs another wanted quality of a movie, unless it keeps failing', async () => {
		const file = 'Test.Movie.2020.720p.WEB-DL.H264-OLD';
		seedMovie({ desiredQualities: ['1080p', '720p'], consecutiveFailureCount: 5 }, file);
		await runMovie(RELEASE);
		expect(mocks.grab).not.toHaveBeenCalled();

		testDb.db.update(movies).set({ consecutiveFailureCount: 0 }).run();
		await runMovie(RELEASE);

		expect(grabbedTitles()).toEqual([RELEASE]);
	});

	it('grabs nothing while automatic search is paused', async () => {
		seedMovie();
		await setAutoSearchGloballyPaused(true);

		await runMovie(RELEASE);

		expect(mocks.grab).not.toHaveBeenCalled();
	});

	it('grabs nothing while imported files wait', async () => {
		seedMovie({}, 'Test.Movie.2020.720p.HDTV.h264-OLD');
		mocks.importsWaiting.mockResolvedValue(true);

		const result = await runMovie(RELEASE);

		expect(result.waitingForImport).toBe(true);
		expect(mocks.grab).not.toHaveBeenCalled();
	});

	it('says so when the pause is switched on, or an import begins, on the way', async () => {
		seedMovie();
		seedSeries([{ episodeNumber: 1 }]);
		const candidates = {
			movies: new Map([['movie-1', [release(RELEASE)]]]),
			series: new Map([['series-1', [release('Test.Show.S01E01.1080p.WEB-DL.H264-GRP')]]])
		};
		// Not yet waiting at the first check, nor at that of the search for movies
		mocks.importsWaiting.mockResolvedValueOnce(false).mockResolvedValueOnce(false);
		mocks.importsWaiting.mockResolvedValue(true);

		const waiting = await service.grabFromCandidates(candidates);

		expect(waiting).toMatchObject({ waitingForImport: true, items: [{ itemId: 'movie-1' }] });
		expect(grabbedTitles()).toEqual([RELEASE]);

		mocks.grab.mockClear();
		mocks.importsWaiting.mockResolvedValue(false);
		mocks.grab.mockImplementation(async () => {
			await setAutoSearchGloballyPaused(true);
			return createGrabResponse();
		});

		const paused = await service.grabFromCandidates(candidates);

		expect(paused).toMatchObject({ paused: true, items: [{ itemId: 'movie-1' }] });
		expect(grabbedTitles()).toEqual([RELEASE]);
	});

	it.each([
		{ upgrades: 'all', reasons: ['missing', 'upgrade'] },
		{ upgrades: 'cutoffUnmet', reasons: ['missing', 'cutoff_unmet'] },
		{ upgrades: 'none', reasons: ['missing'] }
	] as const)('replaces files as asked: $upgrades', async ({ upgrades, reasons }) => {
		seedMovie({}, 'Test.Movie.2020.720p.HDTV.h264-OLD');
		seedMovie({ id: 'movie-2', tmdbId: 9, title: 'Other Movie', path: 'Other' });

		await service.grabFromCandidates(
			{
				movies: new Map([
					['movie-1', [release(RELEASE)]],
					['movie-2', [release('Other.Movie.2020.1080p.WEB-DL.H264-GRP')]]
				]),
				series: new Map()
			},
			{ upgrades }
		);

		const requests = mocks.grab.mock.calls as [GrabRequest][];
		expect(requests.map(([request]) => request.options.grabReason)).toEqual(reasons);
	});

	it('grabs a better release as an upgrade', async () => {
		seedMovie({ lastSearchTime: JUST_NOW }, 'Test.Movie.2020.720p.HDTV.h264-OLD');

		const result = await runMovie(RELEASE);

		expect(grabbedTitles()).toEqual([RELEASE]);
		expect(result.items).toMatchObject([{ grabbed: true, isUpgrade: true }]);
		expect(testDb.db.select().from(movies).get()?.lastSearchTime).toBe(JUST_NOW);
	});

	it.each(['Test.Movie.2020.720p.HDTV.h264-GRP', 'Test.Movie.2020.1080p.WEB-DL.H264-GRP'])(
		'does not grab %s for a movie that has as good a file',
		async (title) => {
			seedMovie({}, 'Test.Movie.2020.1080p.WEB-DL.H264-OLD');

			await runMovie(title);

			expect(mocks.grab).not.toHaveBeenCalled();
		}
	);

	it('does not touch movies without a candidate', async () => {
		seedMovie();
		seedMovie({ id: 'movie-2', tmdbId: 9, title: 'Other Movie', path: 'Other' });

		const result = await runMovie(RELEASE);

		expect(result.items.map((item) => item.itemId)).toEqual(['movie-1']);
		expect(mocks.searchEnhanced).toHaveBeenCalledOnce();
	});

	it('says so when it is cancelled on the way, with what it grabbed before', async () => {
		seedMovie();
		seedSeries([{ episodeNumber: 1 }]);
		const cancellation = new AbortController();
		mocks.grab.mockImplementation(async () => {
			cancellation.abort();
			return createGrabResponse();
		});

		const result = await service.grabFromCandidates(
			{
				movies: new Map([['movie-1', [release(RELEASE)]]]),
				series: new Map([['series-1', [release('Test.Show.S01E01.1080p.WEB-DL.H264-GRP')]]])
			},
			{ signal: cancellation.signal }
		);

		expect(result).toMatchObject({
			cancelled: true,
			items: [{ itemId: 'movie-1', grabbed: true }]
		});
		expect(grabbedTitles()).toEqual([RELEASE]);
	});

	it('says so too when the search that was cancelled was the last one', async () => {
		seedMovie();
		const cancellation = new AbortController();
		mocks.grab.mockImplementation(async () => {
			cancellation.abort();
			return createGrabResponse();
		});

		const result = await service.grabFromCandidates(
			{ movies: new Map([['movie-1', [release(RELEASE)]]]), series: new Map() },
			{ signal: cancellation.signal, upgrades: 'none' }
		);

		expect(result).toMatchObject({
			cancelled: true,
			items: [{ itemId: 'movie-1', grabbed: true }]
		});
	});

	it('counts as cancelled when the cancel comes while an import begins', async () => {
		seedMovie();
		const cancellation = new AbortController();
		// Not waiting at the first check; at that of the search for movies it is, and the run is cancelled
		mocks.importsWaiting.mockResolvedValueOnce(false).mockImplementationOnce(async () => {
			cancellation.abort();
			return true;
		});

		const result = await service.grabFromCandidates(
			{ movies: new Map([['movie-1', [release(RELEASE)]]]), series: new Map() },
			{ signal: cancellation.signal }
		);

		expect(result.cancelled).toBe(true);
		expect(result.waitingForImport).toBeUndefined();
		expect(mocks.grab).not.toHaveBeenCalled();
	});

	it('does not throw when it is cancelled during an upgrade, and keeps what it grabbed until then', async () => {
		seedMovie();
		seedMovie(
			{ id: 'movie-2', tmdbId: 9, title: 'Other Movie', path: 'Other' },
			'Other.Movie.2020.720p.HDTV.h264-OLD'
		);
		const cancellation = new AbortController();
		mocks.grab.mockResolvedValueOnce(createGrabResponse()).mockImplementationOnce(async () => {
			cancellation.abort();
			return createGrabResponse();
		});

		const result = await service.grabFromCandidates(
			{
				movies: new Map([
					['movie-1', [release(RELEASE)]],
					['movie-2', [release('Other.Movie.2020.1080p.WEB-DL.H264-GRP')]]
				]),
				series: new Map()
			},
			{ signal: cancellation.signal }
		);

		expect(mocks.grab).toHaveBeenCalledTimes(2);
		expect(result.cancelled).toBe(true);
		expect(result.items).toMatchObject([
			{ itemId: 'movie-1', grabbed: true, isUpgrade: false },
			{ itemId: 'movie-2', grabbed: true, isUpgrade: true }
		]);
		expect(result.summary.grabbed).toBe(2);
	});

	it('goes on to no further search once it is cancelled during an upgrade', async () => {
		seedMovie({}, 'Test.Movie.2020.720p.HDTV.h264-OLD');
		seedSeries([{ episodeNumber: 1, hasFile: true }]);
		const cancellation = new AbortController();
		mocks.grab.mockImplementationOnce(async () => {
			cancellation.abort();
			return createGrabResponse();
		});

		const result = await service.grabFromCandidates(
			{
				movies: new Map([['movie-1', [release(RELEASE)]]]),
				series: new Map([['series-1', [release('Test.Show.S01E01.1080p.WEB-DL.H264-GRP')]]])
			},
			{ signal: cancellation.signal }
		);

		expect(grabbedTitles()).toEqual([RELEASE]);
		expect(result).toMatchObject({
			cancelled: true,
			items: [{ itemId: 'movie-1', grabbed: true, isUpgrade: true }]
		});
	});

	it('stops before an upgrade when an import begins on the way', async () => {
		seedMovie({}, 'Test.Movie.2020.720p.HDTV.h264-OLD');
		// Not yet waiting at the first check, nor at that of the search for missing movies
		mocks.importsWaiting.mockResolvedValueOnce(false).mockResolvedValueOnce(false);
		mocks.importsWaiting.mockResolvedValue(true);

		const result = await runMovie(RELEASE);

		expect(result.waitingForImport).toBe(true);
		expect(mocks.grab).not.toHaveBeenCalled();
	});

	it('stops before the upgrades of the series when an import begins after those of the movies', async () => {
		seedMovie({}, 'Test.Movie.2020.720p.HDTV.h264-OLD');
		seedSeries([{ episodeNumber: 1, hasFile: true }]);
		// Not yet waiting at the first check, in the two searches for missing content, before the movies
		for (let check = 0; check < 4; check++) mocks.importsWaiting.mockResolvedValueOnce(false);
		mocks.importsWaiting.mockResolvedValue(true);

		const result = await service.grabFromCandidates({
			movies: new Map([['movie-1', [release(RELEASE)]]]),
			series: new Map([['series-1', [release('Test.Show.S01E01.1080p.WEB-DL.H264-GRP')]]])
		});

		expect(result.waitingForImport).toBe(true);
		expect(grabbedTitles()).toEqual([RELEASE]);
	});

	it('does not make an upgrade search outside such a run wait for an import', async () => {
		seedMovie({}, 'Test.Movie.2020.720p.HDTV.h264-OLD');
		indexerSearch.mockResolvedValue([release(RELEASE)]);
		mocks.importsWaiting.mockResolvedValue(true);

		const result = await service.searchForUpgrades({ ignoreCooldown: true });

		expect(result.waitingForImport).toBeUndefined();
		expect(grabbedTitles()).toEqual([RELEASE]);
	});

	it('throws when an upgrade search outside such a run is cancelled', async () => {
		seedMovie({}, 'Test.Movie.2020.720p.HDTV.h264-OLD');
		indexerSearch.mockResolvedValue([release(RELEASE)]);
		const cancellation = new AbortController();
		mocks.grab.mockImplementationOnce(async () => {
			cancellation.abort();
			return createGrabResponse();
		});

		await expect(
			service.searchForUpgrades({ ignoreCooldown: true, signal: cancellation.signal })
		).rejects.toThrow();
	});

	it('does not change a search outside such a run', async () => {
		seedMovie();
		indexerSearch.mockResolvedValue([release(RELEASE)]);
		await runMovie();
		expect(indexerSearch).not.toHaveBeenCalled();

		await service.searchMissingMovies();

		expect(indexerSearch).toHaveBeenCalled();
		expect(grabbedTitles()).toEqual([RELEASE]);
		expect(testDb.db.select().from(movies).get()?.lastSearchTime).not.toBeNull();
	});
});

describe('grabFromCandidates for series', () => {
	const pack = 'Test.Show.S01.1080p.WEB-DL.H264-GRP';
	const episode = (number: number) => `Test.Show.S01E0${number}.1080p.WEB-DL.H264-GRP`;

	it('grabs a missing episode, but not one that has not aired', async () => {
		seedSeries([
			{ episodeNumber: 1, lastSearchTime: JUST_NOW },
			{ episodeNumber: 2, airDate: '2999-01-01' }
		]);

		await runSeries(episode(1), episode(2));

		expect(grabs()).toEqual([{ title: episode(1), episodeIds: ['series-1-s1e1'] }]);
		expect(indexerSearch).not.toHaveBeenCalled();
		const stored = testDb.db.select().from(episodes).all();
		expect(stored.map((row) => row.lastSearchTime)).toEqual([JUST_NOW, null]);
	});

	it('grabs nothing for a series that is not monitored or keeps failing', async () => {
		seedSeries([{ episodeNumber: 1 }], { monitored: false });
		seedSeries(
			[{ episodeNumber: 1, consecutiveFailureCount: 5 }],
			{ tmdbId: 3, path: 'Second' },
			'series-2'
		);

		await service.grabFromCandidates({
			movies: new Map(),
			series: new Map([
				['series-1', [release(episode(1))]],
				['series-2', [release(episode(1))]]
			])
		});

		expect(mocks.grab).not.toHaveBeenCalled();
	});

	it('only looks at the episodes a release can be for', async () => {
		seedSeries(Array.from({ length: 30 }, (_, index) => ({ episodeNumber: index + 1 })));
		seedSeries([{ episodeNumber: 3 }], { tmdbId: 3, title: 'Other Show', path: 'O' }, 'series-2');

		await runSeries(episode(3));

		expect(mocks.searchEnhanced).toHaveBeenCalledOnce();
		expect(mocks.searchEnhanced.mock.calls[0][0]).toMatchObject({ season: 1, episode: 3 });
	});

	it.each([
		['a season without any file', [false, false, false]],
		['a season with a single gap', [true, true, true, false]]
	])('decides on a season pack like a search does for %s', async (_case, files) => {
		seedSeries(files.map((hasFile, index) => ({ episodeNumber: index + 1, hasFile })));
		indexerSearch.mockImplementation(async (criteria) =>
			criteria.searchType === 'tv' ? [release(pack, 9_000_000_000)] : []
		);
		await service.searchMissingEpisodes();
		const bySearch = grabs();
		mocks.grab.mockClear();

		await service.grabFromCandidates({
			movies: new Map(),
			series: new Map([['series-1', [release(pack, 9_000_000_000)]]])
		});

		expect(bySearch.length).toBeGreaterThan(0);
		// Taken once, not again as an upgrade of the episodes that have a file.
		expect(grabs()).toEqual(bySearch);
	});

	it('looks at every episode, also beyond the cap that spares the indexers', async () => {
		const numbers = Array.from({ length: 45 }, (_, index) => index + 1);
		seedSeries(numbers.map((episodeNumber) => ({ episodeNumber })));
		const titles = numbers.map(
			(number) => `Test.Show.S01E${String(number).padStart(2, '0')}.1080p.WEB-DL.H264-GRP`
		);

		await runSeries(...titles);

		expect(grabbedTitles().sort()).toEqual(titles);
	});

	it('takes as many releases for a missing language in one run as an upgrade search does', async () => {
		const words = ['Alpha', 'Bravo', 'Charlie', 'Delta', 'Echo', 'Foxtrot'];
		const movieReleases = new Map<string, ReleaseResult[]>();
		words.forEach((word, index) => {
			const id = `movie-${index + 1}`;
			seedMovie(
				{ id, tmdbId: 100 + index, title: `Test Movie ${word}`, path: `Test Movie ${word} (2020)` },
				`Test.Movie.${word}.2020.720p.HDTV.h264-OLD`
			);
			movieReleases.set(id, [release(`Test.Movie.${word}.2020.1080p.WEB-DL.H264-GRP`)]);
		});
		seedSeries(words.map((_, index) => ({ episodeNumber: index + 1, hasFile: true })));
		mocks.grab.mockResolvedValue({
			...createGrabResponse(),
			decision: { ...createGrabResponse().decision, takenForLanguages: ['de'] }
		});

		await service.grabFromCandidates({
			movies: movieReleases,
			series: new Map([['series-1', words.map((_, index) => release(episode(index + 1)))]])
		});

		const refusals = (mocks.grab.mock.calls as [GrabRequest][]).map(
			([request]) => request.options.ignoreAudioGap
		);
		expect(refusals).toHaveLength(12);
		expect(refusals.slice(0, 10)).toEqual(Array(10).fill(undefined));
		expect(refusals.slice(10)).toEqual([
			expect.stringContaining('already taken 10 releases'),
			expect.stringContaining('already taken 10 releases')
		]);
	});

	it('does not change what a cancelled search outside such a run returns', async () => {
		seedSeries([{ episodeNumber: 1 }, { episodeNumber: 2 }]);
		indexerSearch.mockImplementation(async (criteria) =>
			criteria.searchType === 'tv' ? [release(episode(1)), release(episode(2))] : []
		);
		const cancellation = new AbortController();
		mocks.grab.mockImplementationOnce(async () => {
			cancellation.abort();
			return createGrabResponse();
		});

		const result = await service.searchMissingEpisodes(cancellation.signal);

		expect(mocks.grab).toHaveBeenCalledOnce();
		// Outside a run the series that was cut off is not in the result.
		expect(result.items).toEqual([]);
	});

	it('grabs a better release of an episode as an upgrade', async () => {
		seedSeries([
			{ episodeNumber: 1, hasFile: true },
			{ episodeNumber: 2, hasFile: true }
		]);

		const result = await runSeries(episode(1), 'Test.Show.S01E02.720p.HDTV.h264-GRP');

		expect(grabbedTitles()).toEqual([episode(1)]);
		expect(result.items.filter((item) => item.grabbed)).toMatchObject([{ isUpgrade: true }]);
	});
});

describe('grabFromCandidates that is cancelled during a grab', () => {
	type Candidates = Parameters<typeof service.grabFromCandidates>[0];
	const QUALITY = '1080p.WEB-DL.H264-GRP';
	const none = new Map<string, ReleaseResult[]>();

	it.each<[string, () => Candidates]>([
		[
			'missing episodes',
			() => {
				seedSeries([{ episodeNumber: 1 }, { episodeNumber: 2 }]);
				const episodes = [1, 2].map((number) => release(`Test.Show.S01E0${number}.${QUALITY}`));
				return { movies: none, series: new Map([['series-1', episodes]]) };
			}
		],
		[
			'missing seasons',
			() => {
				seedSeries([{ episodeNumber: 1 }, { episodeNumber: 1, seasonNumber: 2 }]);
				const packs = [1, 2].map((number) =>
					release(`Test.Show.S0${number}.${QUALITY}`, 9_000_000_000)
				);
				return { movies: none, series: new Map([['series-1', packs]]) };
			}
		],
		[
			'another wanted quality of two movies',
			() => {
				seedMovie({ desiredQualities: ['1080p', '720p'] }, 'Test.Movie.2020.720p.WEB-DL.H264-OLD');
				seedMovie(
					{
						id: 'movie-2',
						tmdbId: 2,
						title: 'Other Movie',
						path: 'Other Movie (2020)',
						desiredQualities: ['1080p', '720p']
					},
					'Other.Movie.2020.720p.WEB-DL.H264-OLD'
				);
				return {
					movies: new Map([
						['movie-1', [release(`Test.Movie.2020.${QUALITY}`)]],
						['movie-2', [release(`Other.Movie.2020.${QUALITY}`)]]
					]),
					series: none
				};
			}
		],
		[
			'better releases of two qualities of a movie',
			() => {
				seedMovie({ desiredQualities: ['1080p', '720p'] }, 'Test.Movie.2020.1080p.HDTV.h264-OLD');
				testDb.db
					.insert(movieFiles)
					.values({
						movieId: 'movie-1',
						relativePath: 'Test.Movie.2020.720p.HDTV.h264-OLD.mkv',
						sceneName: 'Test.Movie.2020.720p.HDTV.h264-OLD',
						quality: { resolution: '720p', source: 'hdtv', codec: 'h264' },
						size: 2_000_000_000
					})
					.run();
				const better = ['1080p', '720p'].map((resolution) =>
					release(`Test.Movie.2020.${resolution}.WEB-DL.H264-GRP`)
				);
				return { movies: new Map([['movie-1', better]]), series: none };
			}
		]
	])('reports what was grabbed of %s until then', async (_what, seed) => {
		const candidates = seed();
		const cancellation = new AbortController();
		mocks.grab.mockImplementationOnce(async () => {
			cancellation.abort();
			return createGrabResponse();
		});

		const result = await service.grabFromCandidates(candidates, { signal: cancellation.signal });

		expect(mocks.grab).toHaveBeenCalledOnce();
		expect(result.cancelled).toBe(true);
		const reported = result.items.filter((item) => item.grabbed);
		expect(reported.map((item) => item.grabbedRelease)).toEqual(grabbedTitles());
	});
});
