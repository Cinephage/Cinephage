/**
 * A search downloads only what is monitored, also when that changes while it
 * runs. Database, search strategies and grab service are real; the indexers,
 * the grab decision and the download client are not.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { createTestDb, destroyTestDb, type TestDatabase } from '../../../test/db-helper';
import {
	episodes,
	libraries,
	movies,
	rootFolders,
	seasons,
	series
} from '#lib/server/db/schema.js';

const testDb: TestDatabase = createTestDb();
vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	}
}));

const h = vi.hoisted(() => ({
	searchEnhanced: vi.fn(),
	handle: vi.fn(),
	runSearch: undefined as undefined | (() => Promise<unknown>)
}));

vi.mock('#lib/server/workers/index.js', () => ({
	SearchWorker: class {
		constructor(options: { searchFn: () => Promise<unknown> }) {
			h.runSearch = options.searchFn;
		}
	},
	workerManager: { spawnInBackground: vi.fn() }
}));
vi.mock('#lib/server/indexers/IndexerManager.js', () => ({
	getIndexerManager: async () => ({
		getIndexers: async () => [],
		getDefinitionCapabilities: () => undefined,
		searchEnhanced: h.searchEnhanced
	})
}));
vi.mock('#lib/server/indexers/search/availability.js', async (original) => ({
	...(await original<object>()),
	evaluateIndexerSearchAvailability: () => ({ ok: true })
}));
vi.mock('#lib/server/services/AlternateTitleService.js', async (original) => ({
	...(await original<object>()),
	fetchAndStoreSeriesAlternateTitles: async () => 0,
	fetchAndStoreMovieAlternateTitles: async () => 0
}));
vi.mock('#lib/server/filters/GrabDecisionPipeline.js', () => ({
	grabDecisionPipeline: {
		evaluate: async () => ({
			accepted: true,
			reason: 'Accepted',
			upgradeStatus: 'new',
			scores: { candidate: 0 },
			audit: { stages: [], finalResult: { accepted: true }, totalDurationMs: 0 }
		})
	}
}));
vi.mock('#lib/server/acquisition/AcquisitionService.js', () => ({
	acquisitionService: {
		createIntent: () => ({ ok: true, intentId: 'intent' }),
		attachQueueId: vi.fn(),
		completeIntent: vi.fn(),
		failIntent: vi.fn()
	}
}));
vi.mock('#lib/server/downloads/handlers/TorrentHandler.js', () => ({
	TorrentHandler: class {
		handle = h.handle;
	}
}));

const { triggerSeriesSearch, triggerMovieSearch } = await import('./LibraryAddService.js');
const { searchOnAdd } = await import('./searchOnAdd.js');

function seasonPack(season: number) {
	const title = `Show.S0${season}.1080p.WEB-DL.x264-GROUP`;
	return {
		title,
		guid: title,
		protocol: 'torrent',
		infoHash: String(season).repeat(40),
		indexerId: 'indexer',
		indexerName: 'Indexer',
		size: 1e9,
		publishDate: new Date(),
		totalScore: 100,
		episodeMatch: { season, seasons: [season], isSeasonPack: true },
		parsed: {
			cleanTitle: 'Show',
			resolution: '1080p',
			episode: { season, seasons: [season], isSeasonPack: true }
		}
	};
}

/** Two seasons of two episodes. */
function seedShow(monitored: boolean, airDate = '2020-01-01') {
	testDb.db.insert(series).values({ id: 's', tmdbId: 1, title: 'Show', path: 'Show' }).run();
	for (const season of [1, 2]) {
		testDb.db
			.insert(seasons)
			.values({ id: `s${season}`, seriesId: 's', seasonNumber: season, monitored })
			.run();
		for (const episode of [1, 2]) {
			testDb.db
				.insert(episodes)
				.values({
					id: `s${season}e${episode}`,
					seriesId: 's',
					seasonId: `s${season}`,
					seasonNumber: season,
					episodeNumber: episode,
					airDate,
					monitored,
					hasFile: false
				})
				.run();
		}
	}
}

const offersPacks = async (criteria: { season?: number }) => ({
	releases: (criteria.season ? [criteria.season] : [1, 2]).map(seasonPack),
	rejectedCount: 0
});

const grabbed = () => h.handle.mock.calls.map(([request]) => request.release.title);

async function searchOnAddOf() {
	await triggerSeriesSearch({ seriesId: 's', tmdbId: 1, title: 'Show' });
	await h.runSearch!();
}

afterAll(() => destroyTestDb(testDb));

beforeEach(() => {
	for (const table of [episodes, seasons, series, movies, libraries, rootFolders]) {
		testDb.db.delete(table).run();
	}
	h.runSearch = undefined;
	h.searchEnhanced.mockReset().mockImplementation(offersPacks);
	h.handle.mockReset().mockResolvedValue({ success: true, queueId: 'q', clientId: 'c' });
});

describe('the search when a series is added', () => {
	it('downloads nothing of a series with nothing monitored', async () => {
		seedShow(false);
		await searchOnAddOf();
		expect(h.searchEnhanced).not.toHaveBeenCalled();
		expect(grabbed()).toEqual([]);
	});

	it('downloads nothing that aired when only future episodes are monitored', async () => {
		seedShow(false);
		testDb.db
			.update(episodes)
			.set({ monitored: true, airDate: '2999-01-01' })
			.where(eq(episodes.id, 's2e2'))
			.run();
		await searchOnAddOf();
		expect(grabbed()).toEqual([]);
	});

	it('still looks for a series that has not aired at all', async () => {
		seedShow(true, '2999-01-01');
		await searchOnAddOf();
		expect(grabbed()).toHaveLength(1);
	});

	it('leaves out a season that is switched off while it runs', async () => {
		seedShow(true);
		h.searchEnhanced.mockImplementation(async (criteria) => {
			testDb.db.update(episodes).set({ monitored: false }).where(eq(episodes.seasonId, 's2')).run();
			return criteria.season ? offersPacks(criteria) : { releases: [], rejectedCount: 0 };
		});
		await searchOnAddOf();
		expect(grabbed()).toEqual(['Show.S01.1080p.WEB-DL.x264-GROUP']);
	});

	it('stops when the series is switched off while it runs', async () => {
		seedShow(true);
		h.searchEnhanced.mockImplementation(async (criteria) => {
			testDb.db.update(series).set({ monitored: false }).run();
			return offersPacks(criteria);
		});
		await searchOnAddOf();
		expect(grabbed()).toEqual([]);
	});
});

it('lets a person search for what is not monitored', async () => {
	seedShow(false);
	await searchOnAdd.searchForSeason({ seriesId: 's', seasonNumber: 1, bypassMonitoring: true });
	expect(grabbed()).toEqual(['Show.S01.1080p.WEB-DL.x264-GROUP']);
});

describe('the search when a movie is added', () => {
	const movie = { movieId: 'm', tmdbId: 2, imdbId: null, title: 'Film' };
	const release = { ...seasonPack(1), title: 'Film.2020.1080p.WEB-DL.x264-GROUP' };

	it.each([
		{ added: true, during: false, expected: 0 },
		{ added: true, during: true, expected: 1 },
		{ added: false, during: false, expected: 1 }
	])('monitored: $added, then $during: $expected grabbed', async ({ added, during, expected }) => {
		testDb.db
			.insert(movies)
			.values({ id: 'm', tmdbId: 2, title: 'Film', path: 'Film', monitored: added })
			.run();
		h.searchEnhanced.mockImplementation(async () => {
			testDb.db.update(movies).set({ monitored: during }).run();
			return { releases: [release], rejectedCount: 0 };
		});
		await triggerMovieSearch(movie);
		await h.runSearch!();
		expect(grabbed()).toHaveLength(expected);
	});
});
