/**
 * Pack selection of the multi-season search: which kind of pack a search
 * may grab for the episodes it was asked to find. Indexers and the grab
 * boundary are mocked; the database and the release parser are real.
 */

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

import {
	createTestDb,
	destroyTestDb,
	clearTestDb,
	type TestDatabase
} from '../../../test/db-helper.js';
import { series, seasons, episodes } from '#lib/server/db/schema.js';
import { parseRelease } from '#lib/server/indexers/parser/index.js';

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

const mockLogger = vi.hoisted(() => ({
	info: vi.fn(),
	warn: vi.fn(),
	error: vi.fn(),
	debug: vi.fn(),
	child: vi.fn().mockReturnThis()
}));
vi.mock('#lib/logging/index.js', () => ({
	logger: mockLogger,
	createChildLogger: vi.fn(() => mockLogger)
}));

const mocks = vi.hoisted(() => ({
	searchEnhanced: vi.fn(),
	grab: vi.fn()
}));

vi.mock('#lib/server/indexers/IndexerManager.js', () => ({
	getIndexerManager: vi.fn(async () => ({ searchEnhanced: mocks.searchEnhanced }))
}));

vi.mock('./GrabService.js', () => ({
	grabService: { grab: mocks.grab }
}));

vi.mock('#lib/server/services/AlternateTitleService.js', () => ({
	getSeriesSearchTitles: vi.fn(async () => [])
}));

// The episode phase is not under test: it finds nothing and does not wait.
vi.mock('./CascadingSearchStrategy.js', () => ({
	getCascadingSearchStrategy: () => ({
		searchEpisodes: vi.fn(async () => ({ results: [], grabbedEpisodeIds: new Set<string>() }))
	})
}));

const { MultiSeasonSearchStrategy } = await import('./MultiSeasonSearchStrategy.js');

const SERIES_ID = 'series-1';
const SERIES_DATA = { id: SERIES_ID, title: 'Test Show', tmdbId: 77, tvdbId: 4242 };
const EPISODES_PER_SEASON = 4;

const COMPLETE_PACK = 'Test.Show.S01-S03.1080p.WEB-DL.H264-GROUP';
const SEASON_1_PACK = 'Test.Show.S01.1080p.WEB-DL.H264-GROUP';
const SEASON_2_PACK = 'Test.Show.S02.1080p.WEB-DL.H264-GROUP';
const SEASONS_1_2_PACK = 'Test.Show.S01-S02.1080p.WEB-DL.H264-GROUP';
const SEASONS_2_3_PACK = 'Test.Show.S02-S03.1080p.WEB-DL.H264-GROUP';
const UNNAMED_COMPLETE_PACK = 'Test.Show.Complete.Series.1080p.WEB-DL.H264-GROUP';
/** Parsed as a complete series that carries season 1 only: the whole series in absolute numbering. */
const ABSOLUTE_COMPLETE_PACK = 'Test.Show.S01E01-E171.of.171.1080p.WEB-DL.H264-GROUP';

/** What the indexer has to offer; a test can replace it. */
let catalogue: string[] = [];

/** A search result as the enrichment hands it over: parsed, with the episode match derived from it. */
function release(title: string) {
	const parsed = parseRelease(title);
	return {
		title,
		size: 10_000_000_000,
		parsed,
		episodeMatch: {
			season: parsed.episode?.season ?? 0,
			seasons: parsed.episode?.seasons,
			episodes: parsed.episode?.episodes ?? [],
			isSeasonPack: parsed.episode?.isSeasonPack ?? false,
			isCompleteSeries: parsed.episode?.isCompleteSeries
		},
		indexerId: 'indexer-1',
		indexerName: 'Test Indexer',
		protocol: 'usenet',
		downloadUrl: `https://example.test/${title}`,
		totalScore: 100
	};
}

interface SeriesFixture {
	/** Regular seasons that are already on disk. */
	onDisk?: number[];
	/** Regular seasons that have not aired yet. */
	unaired?: number[];
	/** Number of aired specials (season 0), none of them on disk. */
	specials?: number;
}

/** Three regular seasons of four episodes each, all aired unless the fixture says otherwise. */
function seedSeries(fixture: SeriesFixture = {}): void {
	const { onDisk = [], unaired = [], specials = 0 } = fixture;
	testDb.db
		.insert(series)
		.values({ id: SERIES_ID, tmdbId: 77, tvdbId: 4242, title: 'Test Show', path: 'Test Show' })
		.run();
	const episodeCounts = new Map([
		[1, EPISODES_PER_SEASON],
		[2, EPISODES_PER_SEASON],
		[3, EPISODES_PER_SEASON]
	]);
	if (specials > 0) episodeCounts.set(0, specials);
	for (const [seasonNumber, episodeCount] of episodeCounts) {
		testDb.db
			.insert(seasons)
			.values({ id: `season-${seasonNumber}`, seriesId: SERIES_ID, seasonNumber })
			.run();
		testDb.db
			.insert(episodes)
			.values(
				Array.from({ length: episodeCount }, (_, index) => ({
					id: `ep-${seasonNumber}-${index + 1}`,
					seriesId: SERIES_ID,
					seasonId: `season-${seasonNumber}`,
					seasonNumber,
					episodeNumber: index + 1,
					airDate: unaired.includes(seasonNumber) ? '2999-01-01' : '2020-06-01',
					hasFile: onDisk.includes(seasonNumber)
				}))
			)
			.run();
	}
}

/** The episodes a caller hands to the search: the wanted ones of the given seasons. */
function wantedEpisodes(seasonNumbers: number[]) {
	return testDb.db
		.select()
		.from(episodes)
		.all()
		.filter((episode) => seasonNumbers.includes(episode.seasonNumber))
		.map((episode) => ({
			id: episode.id,
			seriesId: episode.seriesId,
			seasonNumber: episode.seasonNumber,
			episodeNumber: episode.episodeNumber,
			hasFile: episode.hasFile,
			monitored: episode.monitored
		}));
}

function grabbedTitles(): string[] {
	return mocks.grab.mock.calls.map(
		([request]) => (request as { release: { title: string } }).release.title
	);
}

/** The three pack thresholds the manual "missing" search passes: no pack unless everything is missing. */
const ALL_MISSING_ONLY = {
	completeSeriesThreshold: 100,
	multiSeasonThreshold: 100,
	singleSeasonThreshold: 100
};

/** `seriesEpisodeCount` of the query for complete-series packs, undefined when it was not made. */
function episodeCountOfCompleteSeriesQuery(): number | undefined {
	const call = mocks.searchEnhanced.mock.calls.find(
		([, options]) => options.enrichment.seriesEpisodeCount !== undefined
	);
	return call?.[1].enrichment.seriesEpisodeCount;
}

async function search(
	seasonNumbers: number[],
	extra: Partial<typeof ALL_MISSING_ONLY> & { unwantedSeasons?: number[] } = {}
) {
	const strategy = new MultiSeasonSearchStrategy();
	// The pauses between indexer queries are irrelevant here.
	vi.spyOn(
		strategy as unknown as { delay: (ms: number) => Promise<void> },
		'delay'
	).mockResolvedValue(undefined);
	return strategy.searchWithMultiSeasonPriority({
		seriesData: SERIES_DATA,
		episodes: wantedEpisodes(seasonNumbers),
		searchSource: 'automatic',
		...extra
	});
}

afterAll(() => destroyTestDb(testDb));

beforeEach(() => {
	clearTestDb(testDb);
	testDb.db.delete(episodes).run();
	testDb.db.delete(seasons).run();
	testDb.db.delete(series).run();

	catalogue = [COMPLETE_PACK, SEASON_1_PACK, SEASON_2_PACK];
	mocks.grab.mockReset().mockResolvedValue({ success: true, download: { queueId: 'queue-1' } });
	// A query for one season is answered with that season's packs only, as
	// the orchestrator's season filter does: no complete-series and no
	// multi-season packs. A query without a season is answered with
	// everything the indexer has.
	mocks.searchEnhanced.mockReset().mockImplementation(async (criteria: { season?: number }) => {
		const all = catalogue.map(release);
		const releases =
			criteria.season === undefined
				? all
				: all.filter(({ parsed }) => {
						const episode = parsed.episode;
						if (!episode || episode.isCompleteSeries) return false;
						if (episode.seasons && episode.seasons.length > 1) return false;
						return episode.season === criteria.season;
					});
		return { releases, rejectedCount: 0 };
	});
});

describe('MultiSeasonSearchStrategy pack selection', () => {
	it('grabs a complete-series pack when the whole series is wanted', async () => {
		seedSeries();

		const result = await search([1, 2, 3]);

		expect(grabbedTitles()).toEqual([COMPLETE_PACK]);
		expect(result.summary.completeSeriesPacksGrabbed).toBe(1);
	});

	it('grabs the season pack, not a complete-series pack, when one season of three is wanted', async () => {
		seedSeries();

		const result = await search([1]);

		expect(grabbedTitles()).toEqual([SEASON_1_PACK]);
		expect(result.summary.completeSeriesPacksGrabbed).toBe(0);
		expect(result.summary.singleSeasonPacksGrabbed).toBe(1);
		expect(episodeCountOfCompleteSeriesQuery()).toBeUndefined();
	});

	it('does not fetch the whole series again for the one season that is missing', async () => {
		seedSeries({ onDisk: [1, 3] });

		const result = await search([2]);

		expect(grabbedTitles()).toEqual([SEASON_2_PACK]);
		expect(result.summary.completeSeriesPacksGrabbed).toBe(0);
	});

	// The limit that stays: the threshold is upstream's trade-off between a
	// second download of what is on disk and the convenience of one pack.
	it('still prefers a complete-series pack when 60% or more of the series is wanted', async () => {
		seedSeries({ onDisk: [1] });

		const result = await search([2, 3]);

		expect(grabbedTitles()).toEqual([COMPLETE_PACK]);
		expect(result.summary.completeSeriesPacksGrabbed).toBe(1);
	});

	it('tells the enrichment the episode count of the whole series for a complete-series pack', async () => {
		seedSeries({ onDisk: [1] });

		await search([2, 3]);

		expect(episodeCountOfCompleteSeriesQuery()).toBe(3 * EPISODES_PER_SEASON);
	});

	describe('what counts as the whole series', () => {
		it('leaves out specials that are not searched', async () => {
			// Twelve regular episodes wanted, twelve specials nobody searches:
			// counted, the specials would halve the share and hide the pack.
			seedSeries({ specials: 12 });

			await search([1, 2, 3]);

			expect(grabbedTitles()).toEqual([COMPLETE_PACK]);
			expect(episodeCountOfCompleteSeriesQuery()).toBe(3 * EPISODES_PER_SEASON);
		});

		it('includes the specials when they are searched', async () => {
			// Eight specials wanted, twelve regular episodes on disk: 40% of
			// the twenty episodes, not 67% of the twelve regular ones.
			seedSeries({ onDisk: [1, 2, 3], specials: 8 });

			const result = await search([0]);

			expect(grabbedTitles()).toEqual([]);
			expect(result.summary.completeSeriesPacksGrabbed).toBe(0);
			expect(episodeCountOfCompleteSeriesQuery()).toBeUndefined();
		});

		it('leaves out episodes that have not aired', async () => {
			// Season 1 is everything that exists so far.
			seedSeries({ unaired: [2, 3] });

			await search([1]);

			expect(grabbedTitles()).toEqual([COMPLETE_PACK]);
			expect(episodeCountOfCompleteSeriesQuery()).toBe(EPISODES_PER_SEASON);
		});
	});

	// search-missing.ts passes 100 for every threshold when a user starts a
	// "missing" search by hand: "avoid re-downloading existing episodes".
	describe('with every pack threshold at 100, as the manual missing search sets them', () => {
		it('does not take a complete-series pack while part of the series is on disk', async () => {
			seedSeries({ onDisk: [1, 3] });

			const result = await search([2], ALL_MISSING_ONLY);

			expect(grabbedTitles()).toEqual([SEASON_2_PACK]);
			expect(result.summary.completeSeriesPacksGrabbed).toBe(0);
			expect(episodeCountOfCompleteSeriesQuery()).toBeUndefined();
		});

		it('takes a complete-series pack when nothing is on disk', async () => {
			seedSeries();

			const result = await search([1, 2, 3], ALL_MISSING_ONLY);

			expect(grabbedTitles()).toEqual([COMPLETE_PACK]);
			expect(result.summary.completeSeriesPacksGrabbed).toBe(1);
		});
	});
	// The monitored-only search names the regular seasons without a single
	// monitored episode. Seasons 1 and 2 of three are 67% of the series, so
	// without that a complete-series pack is the first choice.
	describe('with seasons the caller wants nothing of', () => {
		it('does not take a pack that holds one of them', async () => {
			seedSeries();

			const result = await search([1, 2], { unwantedSeasons: [3] });

			expect(grabbedTitles()).toEqual([SEASON_1_PACK, SEASON_2_PACK]);
			expect(result.summary.completeSeriesPacksGrabbed).toBe(0);
			expect(result.summary.multiSeasonPacksGrabbed).toBe(0);
		});

		it('does not go by the single season number a complete-series pack carries', async () => {
			seedSeries();
			catalogue = [ABSOLUTE_COMPLETE_PACK, SEASON_1_PACK, SEASON_2_PACK];

			const result = await search([1, 2], { unwantedSeasons: [3] });

			expect(grabbedTitles()).toEqual([SEASON_1_PACK, SEASON_2_PACK]);
			expect(result.summary.completeSeriesPacksGrabbed).toBe(0);
		});

		it('takes a pack that holds wanted seasons only', async () => {
			seedSeries();
			catalogue = [COMPLETE_PACK, SEASONS_1_2_PACK, SEASON_1_PACK, SEASON_2_PACK];

			await search([1, 2], { unwantedSeasons: [3] });

			expect(grabbedTitles()).toEqual([SEASONS_1_2_PACK]);
		});

		it('takes a pack of wanted seasons that starts after an unwanted one', async () => {
			seedSeries();
			catalogue = [COMPLETE_PACK, SEASONS_2_3_PACK, SEASON_2_PACK];

			await search([2, 3], { unwantedSeasons: [1] });

			expect(grabbedTitles()).toEqual([SEASONS_2_3_PACK]);
		});

		it('does not take a pack that does not name its seasons', async () => {
			seedSeries();
			catalogue = [UNNAMED_COMPLETE_PACK, SEASON_1_PACK, SEASON_2_PACK];

			await search([1, 2], { unwantedSeasons: [3] });

			expect(grabbedTitles()).toEqual([SEASON_1_PACK, SEASON_2_PACK]);
		});

		it('takes that pack when every season is wanted', async () => {
			seedSeries();
			catalogue = [UNNAMED_COMPLETE_PACK, SEASON_1_PACK, SEASON_2_PACK];

			await search([1, 2, 3]);

			expect(grabbedTitles()).toEqual([UNNAMED_COMPLETE_PACK]);
		});

		it('keeps a wider multi-season pack out of the multi-season phase as well', async () => {
			seedSeries();

			// A threshold of 100 skips the complete-series phase for 67%.
			const result = await search([1, 2], { completeSeriesThreshold: 100, unwantedSeasons: [3] });

			expect(grabbedTitles()).toEqual([SEASON_1_PACK, SEASON_2_PACK]);
			expect(result.summary.multiSeasonPacksGrabbed).toBe(0);
		});
	});
});
