/**
 * What an approved series request monitors and what it searches for. Runs the
 * real approval, series add, search-on-add and missing-episode search against
 * a real database; only TMDB, the indexers, grabbing and the worker pool are
 * mocked. The pack and episode searches are watched, and run for real where a
 * test is about which release is taken.
 */

import { describe, it, expect, afterAll, afterEach, beforeEach, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import {
	createTestDb,
	destroyTestDb,
	clearTestDb,
	type TestDatabase
} from '../../../test/db-helper';
import {
	requests,
	settings,
	user,
	series,
	seasons,
	episodes,
	rootFolders
} from '#lib/server/db/schema.js';
import { createTestUser } from '../../../test/fixtures/auth.js';

const testDb: TestDatabase = createTestDb();

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	}
}));

const mockLogger = vi.hoisted(() => ({
	info: vi.fn(),
	warn: vi.fn(),
	error: vi.fn(),
	debug: vi.fn(),
	child: vi.fn().mockReturnThis(),
	fatal: vi.fn(),
	trace: vi.fn()
}));

vi.mock('#lib/logging/index.js', () => ({
	logger: mockLogger,
	createChildLogger: vi.fn(() => mockLogger),
	createRequestLogger: vi.fn(() => mockLogger),
	runWithLogContext: vi.fn((_ctx: unknown, fn: () => unknown) => fn())
}));

/** Three seasons of two episodes; season 0 holds one special. */
const tmdbSeasons = vi.hoisted(
	(): { season_number: number; episode_count: number; listed?: number }[] => [
		{ season_number: 0, episode_count: 1 },
		{ season_number: 1, episode_count: 2 },
		{ season_number: 2, episode_count: 2 },
		{ season_number: 3, episode_count: 2 }
	]
);

/** Season 2's second episode has not aired yet. */
function airDate(season: number, episode: number): string {
	return season === 2 && episode === 2 ? '2999-01-01' : '2020-01-01';
}

vi.mock('#lib/server/tmdb.js', () => ({
	tmdb: {
		getTVShow: vi.fn(async () => ({
			name: 'Test Show',
			first_air_date: '2020-01-01',
			original_language: 'en',
			genres: [],
			seasons: tmdbSeasons
		})),
		getTvExternalIds: vi.fn(async () => ({ imdb_id: null, tvdb_id: null })),
		getTVExternalIds: vi.fn(async () => ({ imdb_id: null, tvdb_id: null })),
		getEpisodeGroups: vi.fn(async () => ({ results: [] })),
		getSeason: vi.fn(async (_tmdbId: number, seasonNumber: number) => ({
			episodes: Array.from(
				{
					length: tmdbSeasons[seasonNumber]?.listed ?? tmdbSeasons[seasonNumber]?.episode_count ?? 0
				},
				(_, index) => ({
					id: seasonNumber * 1000 + index + 1,
					season_number: seasonNumber,
					episode_number: index + 1,
					name: `Episode ${index + 1}`,
					air_date: airDate(seasonNumber, index + 1)
				})
			)
		}))
	}
}));

const workerRuns = vi.hoisted(() => [] as Promise<unknown>[]);
vi.mock('#lib/server/workers/index.js', () => ({
	SearchWorker: class {
		constructor(public options: { searchFn: () => Promise<unknown> }) {}
	},
	workerManager: {
		spawnInBackground: (worker: { options: { searchFn: () => Promise<unknown> } }) => {
			workerRuns.push(worker.options.searchFn());
		}
	}
}));

const searchEnhanced = vi.hoisted(() => vi.fn());
vi.mock('#lib/server/indexers/IndexerManager.js', () => ({
	getIndexerManager: vi.fn(async () => ({
		searchEnhanced,
		getIndexers: async () => [],
		getDefinitionCapabilities: () => undefined,
		getDefinition: () => undefined
	}))
}));
vi.mock('#lib/server/indexers/search/availability.js', () => ({
	evaluateIndexerSearchAvailability: vi.fn(() => ({ ok: true }))
}));
vi.mock('#lib/server/indexers/search/profile-indexer-filter.js', () => ({
	resolveAllowedIndexerIds: vi.fn(async () => undefined)
}));
vi.mock('#lib/server/library/searchOnAdd/search-request.js', () => ({
	preflightIndexerSearch: vi.fn(async () => ({ ok: true, indexers: [], indexerManager: {} })),
	buildSearchCriteria: vi.fn(),
	searchReleases: vi.fn()
}));

const searchWithMultiSeasonPriority = vi.hoisted(() => vi.fn());
vi.mock('#lib/server/downloads/MultiSeasonSearchStrategy.js', async (importOriginal) => ({
	...(await importOriginal<object>()),
	getMultiSeasonSearchStrategy: () => ({ searchWithMultiSeasonPriority })
}));

const grab = vi.hoisted(() => vi.fn());
vi.mock('#lib/server/downloads/GrabService.js', () => ({ grabService: { grab } }));

vi.mock('#lib/server/blocked-media/service.js', () => ({
	blockedMediaService: { isBlocked: vi.fn(async () => false) }
}));
vi.mock('#lib/server/library/LibraryEntityService.js', () => ({
	getLibraryEntityService: vi.fn(() => ({
		resolveOwningLibraryForRootFolder: vi.fn(async () => ({ id: null }))
	}))
}));
vi.mock('#lib/server/library/naming/NamingSettingsService.js', () => ({
	namingSettingsService: { getConfigSync: () => ({}) }
}));
vi.mock('#lib/server/library/naming/NamingService.js', () => ({
	NamingService: class {
		generateSeriesFolderName() {
			return 'Test Show';
		}
	}
}));
vi.mock('#lib/server/library/naming/localization.js', () => ({
	resolveLocalizedTitlesForFormats: vi.fn(async () => ({}))
}));
vi.mock('#lib/server/services/AlternateTitleService.js', () => ({
	fetchAndStoreSeriesAlternateTitles: vi.fn(async () => undefined),
	getSeriesSearchTitles: vi.fn(async () => ['Test Show'])
}));

const { getRequestService } = await import('./RequestService.js');
const {
	findLibrarySeries,
	forgetRequestRefreshes,
	requireListedEpisodes,
	REQUEST_REFRESH_COOLDOWN_MS
} = await import('./series-scope.js');
const { tmdb } = await import('#lib/server/tmdb.js');
const { REQUEST_REFUSALS } = await import('#lib/shared/request-refusals.js');
const { getRequestSettingsService } = await import('./RequestSettingsService.js');
const { searchOnAdd } = await import('#lib/server/library/searchOnAdd/index.js');
const { MultiSeasonSearchStrategy } =
	await import('#lib/server/downloads/MultiSeasonSearchStrategy.js');
const { parseRelease } = await import('#lib/server/indexers/parser/ReleaseParser.js');
const { releaseFilterForScope } =
	await import('#lib/server/library/searchOnAdd/scope-release-filter.js');

const searchForSeries = vi.spyOn(searchOnAdd, 'searchForSeries');

let adminId: string;

afterAll(() => {
	destroyTestDb(testDb);
});

beforeEach(async () => {
	await Promise.all(workerRuns.splice(0));
	clearTestDb(testDb);
	forgetRequestRefreshes();
	testDb.db.delete(requests).run();
	testDb.db.delete(settings).run();
	testDb.db.delete(user).run();
	getRequestSettingsService().invalidateCache();
	vi.clearAllMocks();
	searchForSeries.mockResolvedValue({ success: false });
	searchWithMultiSeasonPriority.mockResolvedValue({
		results: [],
		seasonPacks: [],
		multiSeasonPacks: [],
		summary: {
			searched: 1,
			found: 0,
			grabbed: 0,
			completeSeriesPacksGrabbed: 0,
			multiSeasonPacksGrabbed: 0,
			singleSeasonPacksGrabbed: 0,
			individualEpisodesGrabbed: 0
		}
	});

	adminId = randomUUID();
	testDb.db
		.insert(user)
		.values(
			createTestUser({ id: adminId, username: 'admin', email: 'a@test.local', role: 'admin' })
		)
		.run();
	testDb.db
		.insert(rootFolders)
		.values({ id: 'rf-tv', name: 'TV', path: '/media/tv', mediaType: 'tv', isDefault: true })
		.onConflictDoNothing()
		.run();
});

/** A series as a request for season 1 leaves it once season 1 is complete. */
function insertSeriesWithSeasonOne() {
	testDb.db
		.insert(series)
		.values({ id: 's-1', tmdbId: 77, title: 'Test Show', path: 'Test Show', monitored: true })
		.run();
	for (const { season_number: season, episode_count: count } of tmdbSeasons) {
		testDb.db
			.insert(seasons)
			.values({
				id: `season-${season}`,
				seriesId: 's-1',
				seasonNumber: season,
				monitored: season === 1
			})
			.run();
		for (let episode = 1; episode <= count; episode++) {
			testDb.db
				.insert(episodes)
				.values({
					id: `${season}x${episode}`,
					seriesId: 's-1',
					seasonId: `season-${season}`,
					tmdbId: season * 1000 + episode,
					seasonNumber: season,
					episodeNumber: episode,
					airDate: airDate(season, episode),
					monitored: season === 1,
					hasFile: season === 1
				})
				.run();
		}
	}
}

async function approve(input: {
	seasons?: number[];
	episodes?: { seasonNumber: number; episodeNumber: number }[];
}) {
	const request = await getRequestService().create(
		{ id: adminId, role: 'admin' },
		{ mediaType: 'series', tmdbId: 77, ...input }
	);
	await Promise.all(workerRuns);
	expect(request.failureReason).toBeNull();
}

function monitoredEpisodes(): string[] {
	return testDb.db
		.select()
		.from(episodes)
		.where(eq(episodes.monitored, true))
		.all()
		.map((e) => `${e.seasonNumber}x${e.episodeNumber}`)
		.sort();
}

function monitoredSeasons(): number[] {
	return testDb.db
		.select()
		.from(seasons)
		.where(eq(seasons.monitored, true))
		.all()
		.map((s) => s.seasonNumber)
		.sort();
}

/** Episodes handed to the pack and episode search, as "SxE". */
function searchedEpisodes(): string[] {
	return searchWithMultiSeasonPriority.mock.calls
		.flatMap(([options]) => options.episodes)
		.map((e: { seasonNumber: number; episodeNumber: number }) => {
			return `${e.seasonNumber}x${e.episodeNumber}`;
		})
		.sort();
}

describe('request for a further season of a series in the library', () => {
	it('monitors the whole season and searches its aired episodes only', async () => {
		insertSeriesWithSeasonOne();

		await approve({ seasons: [2] });

		// Aired and unaired alike; season 3 and the specials stay as they were.
		expect(monitoredEpisodes()).toEqual(['1x1', '1x2', '2x1', '2x2']);
		expect(monitoredSeasons()).toEqual([1, 2]);
		expect(searchedEpisodes()).toEqual(['2x1']);
		expect(searchForSeries).not.toHaveBeenCalled();
	});

	it('covers several requested seasons', async () => {
		insertSeriesWithSeasonOne();

		await approve({ seasons: [2, 3] });

		expect(monitoredEpisodes()).toEqual(['1x1', '1x2', '2x1', '2x2', '3x1', '3x2']);
		expect(monitoredSeasons()).toEqual([1, 2, 3]);
		expect(searchedEpisodes()).toEqual(['2x1', '3x1', '3x2']);
		expect(searchForSeries).not.toHaveBeenCalled();
	});

	it('monitors and searches a single requested episode, without a pack', async () => {
		insertSeriesWithSeasonOne();

		await approve({ episodes: [{ seasonNumber: 3, episodeNumber: 2 }] });

		expect(monitoredEpisodes()).toEqual(['1x1', '1x2', '3x2']);
		expect(monitoredSeasons()).toEqual([1, 3]);
		expect(searchedEpisodes()).toEqual(['3x2']);
		expect(searchForSeries).not.toHaveBeenCalled();
	});

	it('leaves other monitored but missing episodes out of the search', async () => {
		insertSeriesWithSeasonOne();
		testDb.db.update(episodes).set({ hasFile: false }).where(eq(episodes.id, '1x2')).run();

		await approve({ seasons: [3] });

		expect(searchedEpisodes()).toEqual(['3x1', '3x2']);
	});

	it('searches nothing when the requested episodes have not aired', async () => {
		insertSeriesWithSeasonOne();

		await approve({ episodes: [{ seasonNumber: 2, episodeNumber: 2 }] });

		expect(monitoredEpisodes()).toEqual(['1x1', '1x2', '2x2']);
		expect(searchWithMultiSeasonPriority).not.toHaveBeenCalled();
		expect(searchForSeries).not.toHaveBeenCalled();
	});
});

describe('request for a series that is not in the library', () => {
	it('monitors and searches the requested season only', async () => {
		await approve({ seasons: [3] });

		expect(monitoredEpisodes()).toEqual(['3x1', '3x2']);
		expect(monitoredSeasons()).toEqual([3]);
		expect(searchedEpisodes()).toEqual(['3x1', '3x2']);
		expect(searchForSeries).not.toHaveBeenCalled();
	});

	it('keeps a whole season monitored beside a single episode of another', async () => {
		await approve({ seasons: [1], episodes: [{ seasonNumber: 3, episodeNumber: 1 }] });

		expect(monitoredEpisodes()).toEqual(['1x1', '1x2', '3x1']);
		expect(monitoredSeasons()).toEqual([1, 3]);
		expect(searchedEpisodes()).toEqual(['1x1', '1x2', '3x1']);
		expect(searchForSeries).not.toHaveBeenCalled();
	});

	it('does not fall back to a series-wide search for an unaired episode', async () => {
		await approve({ episodes: [{ seasonNumber: 2, episodeNumber: 2 }] });

		expect(monitoredEpisodes()).toEqual(['2x2']);
		expect(searchWithMultiSeasonPriority).not.toHaveBeenCalled();
		expect(searchForSeries).not.toHaveBeenCalled();
	});
});

function refusal(input: {
	seasons?: number[];
	episodes?: { seasonNumber: number; episodeNumber: number }[];
}) {
	return getRequestService().create(
		{ id: adminId, role: 'admin' },
		{ mediaType: 'series', tmdbId: 77, ...input }
	);
}

/** Monitored in the eyes of the scheduled search: series, season and episode. */
function wantedEpisodes(): string[] {
	const show = testDb.db.select().from(series).all()[0];
	const on = new Set(monitoredSeasons());
	return show.monitored ? monitoredEpisodes().filter((e) => on.has(Number(e.split('x')[0]))) : [];
}

describe('flags that did not count before a request', () => {
	it('stay without effect on an unmonitored series', async () => {
		insertSeriesWithSeasonOne();
		testDb.db.update(series).set({ monitored: false }).run();
		testDb.db.update(seasons).set({ monitored: true }).run();
		testDb.db.update(episodes).set({ monitored: true, hasFile: false }).run();

		await approve({ episodes: [{ seasonNumber: 3, episodeNumber: 2 }] });

		expect(wantedEpisodes()).toEqual(['3x2']);
		expect(monitoredSeasons()).toEqual([3]);
		// The specials keep their own flags; their season is off.
		expect(monitoredEpisodes()).toEqual(['0x1', '3x2']);
	});

	it('are switched off in a season the request switches on', async () => {
		insertSeriesWithSeasonOne();
		testDb.db.update(episodes).set({ monitored: true }).where(eq(episodes.seasonNumber, 3)).run();

		await approve({ episodes: [{ seasonNumber: 3, episodeNumber: 1 }] });

		expect(wantedEpisodes()).toEqual(['1x1', '1x2', '3x1']);
		expect(monitoredEpisodes()).toEqual(['1x1', '1x2', '3x1']);
	});

	it('are left alone where they counted already', async () => {
		insertSeriesWithSeasonOne();
		testDb.db.update(seasons).set({ monitored: true }).where(eq(seasons.seasonNumber, 3)).run();
		testDb.db.update(episodes).set({ monitored: true }).where(eq(episodes.id, '3x2')).run();
		testDb.db.update(episodes).set({ monitored: false }).where(eq(episodes.id, '1x2')).run();

		await approve({ episodes: [{ seasonNumber: 3, episodeNumber: 1 }] });

		expect(wantedEpisodes()).toEqual(['1x1', '3x1', '3x2']);
	});
});

describe('the quality ceiling of the requester', () => {
	/** A viewer capped at 720p asks for season 2; the admin approves. */
	async function approveCapped() {
		await getRequestSettingsService().saveRequestSettings({ maxResolution: '720p' });
		const viewerId = randomUUID();
		testDb.db
			.insert(user)
			.values(createTestUser({ id: viewerId, username: 'viewer', email: 'v@test.local' }))
			.run();
		const request = await getRequestService().create(
			{ id: viewerId, role: 'user' },
			{ mediaType: 'series', tmdbId: 77, seasons: [2] }
		);
		await getRequestService().approve(request.id, { id: adminId, role: 'admin' });
		await Promise.all(workerRuns);
		return testDb.db.select().from(requests).where(eq(requests.id, request.id)).get()!;
	}

	const ceilingOfTheSeries = () => testDb.db.select().from(series).get()!.maxResolution;

	it('is on a series the request adds before that is searched', async () => {
		let atSearch: string | null | undefined;
		searchWithMultiSeasonPriority.mockImplementationOnce(async () => {
			atSearch = ceilingOfTheSeries();
			throw new Error('nothing to report');
		});

		await approveCapped();

		expect(atSearch).toBe('720p');
		expect(ceilingOfTheSeries()).toBe('720p');
	});

	it('is not put on a series that is already in the library', async () => {
		insertSeriesWithSeasonOne();

		const request = await approveCapped();

		expect(request.maxResolution).toBe('720p');
		expect(searchedEpisodes()).toEqual(['2x1']);
		expect(ceilingOfTheSeries()).toBeNull();
	});
});

describe('releases a request takes', () => {
	function offer(...titles: string[]) {
		searchEnhanced.mockImplementation(async () => ({
			releases: titles.map((title) => {
				const parsed = parseRelease(title);
				return {
					title,
					parsed,
					// Set by the enricher on every TV release
					episodeMatch: { ...parsed.episode, season: parsed.episode?.season ?? 0 },
					size: 1_000_000_000,
					indexerId: 'indexer',
					protocol: 'usenet'
				};
			}),
			rejectedReleases: []
		}));
	}

	beforeEach(() => {
		const strategy = new MultiSeasonSearchStrategy();
		searchWithMultiSeasonPriority.mockImplementation((options) =>
			strategy.searchWithMultiSeasonPriority(options)
		);
		grab.mockResolvedValue({ success: true });
	});

	const grabbed = () => grab.mock.calls.map(([options]) => options.release.title);

	it('takes no season pack for one episode of a season', async () => {
		insertSeriesWithSeasonOne();
		offer('Test.Show.S03.1080p.WEB-DL-GRP', 'Test.Show.S03E02.1080p.WEB-DL-GRP');

		await approve({ episodes: [{ seasonNumber: 3, episodeNumber: 2 }] });

		expect(grabbed()).toEqual(['Test.Show.S03E02.1080p.WEB-DL-GRP']);
	});

	it('takes nothing when only the season pack is there', async () => {
		insertSeriesWithSeasonOne();
		offer('Test.Show.S03.1080p.WEB-DL-GRP');

		await approve({ episodes: [{ seasonNumber: 3, episodeNumber: 2 }] });

		expect(grabbed()).toEqual([]);
	});

	it('takes no pack holding a season outside the request', async () => {
		insertSeriesWithSeasonOne();
		offer(
			'Test.Show.COMPLETE.1080p.WEB-DL-GRP',
			'Test.Show.S01-S03.1080p.WEB-DL-GRP',
			'Test.Show.S03.1080p.WEB-DL-GRP'
		);

		await approve({ seasons: [3] });

		expect(grabbed()).toEqual(['Test.Show.S03.1080p.WEB-DL-GRP']);
	});

	it('takes a pack of the requested seasons from a longer series', async () => {
		tmdbSeasons.push(
			{ season_number: 4, episode_count: 2 },
			{ season_number: 5, episode_count: 2 }
		);
		try {
			offer(
				'Test.Show.COMPLETE.SERIES.1080p.WEB-DL-GRP',
				'Test.Show.S01-S05.1080p.WEB-DL-GRP',
				'Test.Show.S01-S03.1080p.WEB-DL-GRP'
			);

			await approve({ seasons: [1, 2, 3] });

			// Overlapping season ranges may offer the same pack again, which the
			// real grab service refuses as a duplicate: only what was picked counts.
			expect([...new Set(grabbed())]).toEqual(['Test.Show.S01-S03.1080p.WEB-DL-GRP']);
		} finally {
			tmdbSeasons.splice(4);
		}
	});

	it('takes no range of which only the two ends are known', () => {
		const aired = [1, 25].map((season) => ({
			id: `s${season}`,
			seasonNumber: season,
			episodeNumber: 1,
			airDate: '2020-01-01'
		}));
		const accepts = releaseFilterForScope(aired, new Set(['s1', 's25']));
		const release = (title: string) => {
			const parsed = parseRelease(title);
			return { title, parsed } as unknown as Parameters<typeof accepts>[0];
		};

		expect(accepts(release('Test.Show.S01.1080p.WEB-DL-GRP'))).toBe(true);
		expect(accepts(release('Test.Show.S01-S25.1080p.WEB-DL-GRP'))).toBe(false);
		expect(accepts(release('Test.Show.S01E01-S25E01.1080p.WEB-DL-GRP'))).toBe(false);
	});

	it('takes a pack of exactly the requested seasons', async () => {
		insertSeriesWithSeasonOne();
		offer('Test.Show.S02-S03.1080p.WEB-DL-GRP');

		await approve({ seasons: [2, 3] });

		expect(grabbed()).toEqual(['Test.Show.S02-S03.1080p.WEB-DL-GRP']);
	});
});

describe('request for a season the library has no rows for', () => {
	afterEach(() => {
		tmdbSeasons.splice(4);
		tmdbSeasons[1] = { season_number: 1, episode_count: 2 };
	});

	/** Season 1 gained an episode; seasons 4 and 5 are new. */
	function listMore() {
		tmdbSeasons[1] = { season_number: 1, episode_count: 3 };
		tmdbSeasons.push(
			{ season_number: 4, episode_count: 2 },
			{ season_number: 5, episode_count: 1 }
		);
	}

	it('gives the other new rows the flags a refresh would, with new items wanted', async () => {
		insertSeriesWithSeasonOne();
		testDb.db.update(series).set({ monitorNewItems: 'all' }).run();
		listMore();

		await approve({ seasons: [4] });

		expect(wantedEpisodes()).toEqual(['1x1', '1x2', '1x3', '4x1', '4x2', '5x1']);
		expect(monitoredSeasons()).toEqual([1, 4, 5]);
		expect(searchedEpisodes()).toEqual(['4x1', '4x2']);
	});

	it('leaves a new season off when new items are not wanted', async () => {
		insertSeriesWithSeasonOne();
		testDb.db.update(series).set({ monitorNewItems: 'none' }).run();
		listMore();

		await approve({ seasons: [4] });

		// The new episode still follows its wanted season.
		expect(wantedEpisodes()).toEqual(['1x1', '1x2', '1x3', '4x1', '4x2']);
		expect(monitoredSeasons()).toEqual([1, 4]);
	});

	it('refreshes once for repeated requests within the window', async () => {
		insertSeriesWithSeasonOne();
		tmdbSeasons.push({ season_number: 4, episode_count: 2, listed: 0 });
		vi.useFakeTimers({ toFake: ['Date'] });
		try {
			await expect(refusal({ seasons: [4] })).rejects.toMatchObject({ code: 'not_listed' });
			await expect(refusal({ seasons: [4] })).rejects.toMatchObject({ code: 'not_listed' });
			expect(tmdb.getTvExternalIds).toHaveBeenCalledTimes(1);

			vi.setSystemTime(Date.now() + REQUEST_REFRESH_COOLDOWN_MS);
			await expect(refusal({ seasons: [4] })).rejects.toMatchObject({ code: 'not_listed' });
			expect(tmdb.getTvExternalIds).toHaveBeenCalledTimes(2);
		} finally {
			vi.useRealTimers();
		}
	});

	it('runs one refresh for two requests at the same moment', async () => {
		insertSeriesWithSeasonOne();
		tmdbSeasons.push({ season_number: 4, episode_count: 2 });
		const show = (await findLibrarySeries({ id: 's-1' }))!;
		const scope = { seasons: [4], episodes: [] };

		const [first, second] = await Promise.allSettled([
			requireListedEpisodes(show, scope),
			requireListedEpisodes(show, scope)
		]);

		expect(tmdb.getTvExternalIds).toHaveBeenCalledTimes(1);
		expect([first.status, second.status].sort()).toEqual(['fulfilled', 'rejected']);
		expect([first, second].find((r) => r.status === 'rejected')).toMatchObject({
			reason: { code: 'refresh_running' }
		});
	});
	it('is refused when the source does not list the season', async () => {
		insertSeriesWithSeasonOne();
		tmdbSeasons.push({ season_number: 4, episode_count: 2, listed: 0 });

		await expect(refusal({ seasons: [4] })).rejects.toMatchObject({ code: 'not_listed' });

		expect(testDb.db.select().from(requests).all()).toEqual([]);
		// The refresh stays: the new season follows the series' new items.
		expect(monitoredSeasons()).toEqual([1, 4]);
	});
});

describe('request for a new series whose season could not be fetched', () => {
	/** The season list comes back empty this many times. */
	function emptySeasonThree(times: number) {
		let left = times;
		vi.mocked(tmdb.getSeason).mockImplementation(async (id, seasonNumber) => {
			if (seasonNumber === 3 && left-- > 0) throw new Error('timeout');
			return season(id, seasonNumber);
		});
	}
	let season: typeof tmdb.getSeason;

	beforeEach(() => {
		season = vi.mocked(tmdb.getSeason).getMockImplementation()!;
	});
	afterEach(() => {
		vi.mocked(tmdb.getSeason).mockImplementation(season);
	});

	it('fetches it again', async () => {
		emptySeasonThree(1);

		await approve({ seasons: [3] });

		expect(wantedEpisodes()).toEqual(['3x1', '3x2']);
		expect(searchedEpisodes()).toEqual(['3x1', '3x2']);
	});

	it('fails the request with the reason when it stays missing', async () => {
		emptySeasonThree(Infinity);

		const request = await refusal({ seasons: [1, 3] });

		expect(request.status).toBe('failed');
		expect(request.failureReason).toBe(REQUEST_REFUSALS.not_listed);
		expect(wantedEpisodes()).toEqual([]);
		expect(searchWithMultiSeasonPriority).not.toHaveBeenCalled();
	});
});

describe('request for a series stored in another episode order', () => {
	/** Everything in one stored season, numbered through. */
	function insertRenumberedSeries(withSourceIds: boolean) {
		testDb.db
			.insert(series)
			.values({
				id: 's-1',
				tmdbId: 77,
				title: 'Test Show',
				path: 'Test Show',
				monitored: false,
				episodeOrdering: 'tmdb_group',
				episodeGroupId: 'group-1'
			})
			.run();
		testDb.db
			.insert(seasons)
			.values({ id: 'season-1', seriesId: 's-1', seasonNumber: 1, monitored: true })
			.run();
		['1001', '1002', '2001', '2002', '3001', '3002'].forEach((tmdbId, index) => {
			testDb.db
				.insert(episodes)
				.values({
					id: `1x${index + 1}`,
					seriesId: 's-1',
					seasonId: 'season-1',
					tmdbId: withSourceIds ? Number(tmdbId) : null,
					seasonNumber: 1,
					episodeNumber: index + 1,
					airDate: '2020-01-01',
					monitored: true
				})
				.run();
		});
	}

	it('monitors the episodes the request means, not the season number', async () => {
		insertRenumberedSeries(true);

		await approve({ seasons: [3] });

		expect(monitoredEpisodes()).toEqual(['1x5', '1x6']);
		expect(searchedEpisodes()).toEqual(['1x5', '1x6']);
	});

	it('is refused when the episodes carry nothing to match them by', async () => {
		insertRenumberedSeries(false);

		await expect(refusal({ seasons: [1] })).rejects.toMatchObject({ code: 'ordering_unresolved' });

		expect(testDb.db.select().from(series).all()[0].monitored).toBe(false);
	});
});
