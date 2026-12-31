/**
 * searchBulkEpisodes with the REAL multi-season and cascading strategies and a
 * real in-memory database; only the indexers and the grab are fakes.
 *
 * What is asserted is the flag the grab carries. A manual grab is the user's
 * decision: the grab pipeline switches its blocklist stage off for it, and
 * later safety nets (the terminal-import blocklist of #653, replacing a
 * download that failed) leave it alone. An unattended search that grabs as
 * "interactive" therefore opts its downloads out of all of that.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { createTestDb, destroyTestDb, clearTestDb } from '../../../../test/db-helper';
import { episodes, series } from '#lib/server/db/schema.js';
import { createSearchRelease, createGrabResponse } from '../../../../test/fixtures/releases.js';
import { makeGrabDecisionContext } from '../../../../test/fixtures/filters.js';
import { blocklistService } from '#lib/server/blocklist/BlocklistService.js';
import { BlocklistStage } from '#lib/server/filters/stages/grab/BlocklistStage.js';
import type { GrabDecisionContext } from '#lib/server/filters/stages/grab/types.js';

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

const mocks = vi.hoisted(() => ({
	searchEnhanced: vi.fn(),
	grab: vi.fn()
}));

const INDEXER = {
	id: 'indexer-1',
	name: 'Test Indexer',
	definitionId: 'test-definition',
	enabled: true,
	baseUrl: 'https://example.test',
	alternateUrls: [],
	priority: 1,
	protocol: 'usenet',
	enableAutomaticSearch: true,
	enableInteractiveSearch: true
};

const CAPABILITIES = {
	search: { available: true, supportedParams: [] },
	movieSearch: { available: true, supportedParams: [] },
	tvSearch: { available: true, supportedParams: [] },
	categories: new Map([[5000, 'TV']]),
	supportsPagination: false,
	supportsInfoHash: false,
	limitMax: 100,
	limitDefault: 100
};

vi.mock('#lib/server/indexers/IndexerManager.js', () => ({
	getIndexerManager: async () => ({
		searchEnhanced: mocks.searchEnhanced,
		getIndexers: async () => [INDEXER],
		getDefinitionCapabilities: () => CAPABILITIES,
		getDefinition: () => ({ features: {} })
	})
}));

vi.mock('#lib/server/downloads/GrabService.js', () => ({
	grabService: { grab: mocks.grab }
}));

vi.mock('#lib/server/services/AlternateTitleService.js', () => ({
	getMovieSearchTitles: vi.fn(async () => []),
	getSeriesSearchTitles: vi.fn(async () => []),
	fetchAndStoreMovieAlternateTitles: vi.fn(async () => 0),
	fetchAndStoreSeriesAlternateTitles: vi.fn(async () => 0)
}));

const { searchOnAdd } = await import('./index.js');
const { getMultiSeasonSearchStrategy } =
	await import('#lib/server/downloads/MultiSeasonSearchStrategy.js');
const { getCascadingSearchStrategy } =
	await import('#lib/server/downloads/CascadingSearchStrategy.js');

// The strategies pause between indexer requests; there is no indexer to spare here.
type Pausing = { delay(ms: number): Promise<void> };
vi.spyOn(getMultiSeasonSearchStrategy() as unknown as Pausing, 'delay').mockResolvedValue();
vi.spyOn(getCascadingSearchStrategy() as unknown as Pausing, 'delay').mockResolvedValue();

/** A ten-episode season with one episode missing: no pack search applies. */
async function insertSeriesWithOneMissingEpisode(): Promise<string> {
	const seriesId = randomUUID();
	await testDb.db
		.insert(series)
		.values({ id: seriesId, tmdbId: 4711, title: 'Test Series', path: 'Test Series' });
	const missingId = randomUUID();
	await testDb.db.insert(episodes).values(
		Array.from({ length: 10 }, (_, index) => ({
			id: index === 4 ? missingId : randomUUID(),
			seriesId,
			seasonNumber: 1,
			episodeNumber: index + 1,
			monitored: true,
			hasFile: index !== 4
		}))
	);
	return missingId;
}

beforeEach(() => {
	clearTestDb(testDb);
	vi.clearAllMocks();
	mocks.searchEnhanced.mockResolvedValue({
		releases: [
			createSearchRelease({
				title: 'Test.Series.S01E05.1080p.WEB-DL.H264-GROUP',
				protocol: 'usenet',
				parsed: { resolution: '1080p', source: 'webdl', codec: 'h264', hdr: null }
			})
		],
		rejectedCount: 0
	});
	mocks.grab.mockResolvedValue(createGrabResponse());
});

afterAll(() => {
	destroyTestDb(testDb);
});

describe('searchBulkEpisodes - how the grab is flagged', () => {
	it('grabs as a user-triggered search by default', async () => {
		const episodeId = await insertSeriesWithOneMissingEpisode();

		const result = await searchOnAdd.searchBulkEpisodes([episodeId]);

		expect(result.summary.grabbed).toBe(1);
		expect(mocks.searchEnhanced).toHaveBeenCalledWith(
			expect.objectContaining({ season: 1, episode: 5 }),
			expect.objectContaining({ searchSource: 'interactive' })
		);
		expect(mocks.grab).toHaveBeenCalledTimes(1);
		expect(mocks.grab).toHaveBeenCalledWith(
			expect.objectContaining({
				target: expect.objectContaining({ type: 'episode', episodeId }),
				options: expect.objectContaining({ isAutomatic: false })
			})
		);
	});

	it('grabs as an automatic search when the caller is a background search', async () => {
		const episodeId = await insertSeriesWithOneMissingEpisode();

		const result = await searchOnAdd.searchBulkEpisodes([episodeId], undefined, {
			searchSource: 'automatic'
		});

		expect(result.summary.grabbed).toBe(1);
		expect(mocks.searchEnhanced).toHaveBeenCalledWith(
			expect.objectContaining({ season: 1, episode: 5 }),
			expect.objectContaining({ searchSource: 'automatic' })
		);
		expect(mocks.grab).toHaveBeenCalledTimes(1);
		expect(mocks.grab).toHaveBeenCalledWith(
			expect.objectContaining({
				target: expect.objectContaining({ type: 'episode', episodeId }),
				options: expect.objectContaining({ isAutomatic: true })
			})
		);
	});

	it('marks the grab as an upgrade only for an episode that has a file', async () => {
		const missingId = await insertSeriesWithOneMissingEpisode();
		const [present] = await testDb.db.select().from(episodes).where(eq(episodes.hasFile, true));
		const upgradeFlags = async (episodeId: string) => {
			mocks.grab.mockClear();
			await searchOnAdd.searchBulkEpisodes([episodeId], undefined, { searchSource: 'automatic' });
			return mocks.grab.mock.calls.map(([request]) => request.options.isUpgrade);
		};

		expect(await upgradeFlags(missingId)).toEqual([false]);
		expect(await upgradeFlags(present.id)).toEqual([true]);
	});

	it.each([
		['one episode has a file', [true, false, false], true],
		['no episode has a file', [false, false, false], false]
	])('season pack of the cascading search: %s', async (_label, hasFile, isUpgrade) => {
		const seriesId = randomUUID();
		await testDb.db
			.insert(series)
			.values({ id: seriesId, tmdbId: 4713, title: 'Test Series', path: 'Test Series' });
		const rows = hasFile.map((present, index) => ({
			id: randomUUID(),
			seriesId,
			seasonNumber: 1,
			episodeNumber: index + 1,
			monitored: true,
			hasFile: present
		}));
		await testDb.db.insert(episodes).values(rows);
		mocks.searchEnhanced.mockResolvedValue({
			releases: [
				createSearchRelease({
					title: 'Test.Series.S01.1080p.WEB-DL.H264-GROUP',
					protocol: 'usenet',
					parsed: { resolution: '1080p', episode: { isSeasonPack: true, season: 1, seasons: [1] } }
				})
			],
			rejectedCount: 0
		});

		await getCascadingSearchStrategy().searchEpisodes({
			seriesData: { id: seriesId, title: 'Test Series', tmdbId: 4713 },
			episodes: rows,
			searchSource: 'automatic'
		});

		expect(mocks.grab).toHaveBeenCalledTimes(1);
		expect(mocks.grab).toHaveBeenCalledWith(
			expect.objectContaining({
				target: expect.objectContaining({ type: 'season' }),
				options: expect.objectContaining({ isAutomatic: true, isUpgrade })
			})
		);
	});

	it('does not search when no indexer is enabled for automatic search', async () => {
		const episodeId = await insertSeriesWithOneMissingEpisode();
		INDEXER.enableAutomaticSearch = false;
		try {
			const result = await searchOnAdd.searchBulkEpisodes([episodeId], undefined, {
				searchSource: 'automatic'
			});

			expect(result.error).toBeDefined();
			expect(mocks.searchEnhanced).not.toHaveBeenCalled();
			expect(mocks.grab).not.toHaveBeenCalled();
		} finally {
			INDEXER.enableAutomaticSearch = true;
		}
	});
});

describe('searchBulkEpisodes - a season pack that is on the blocklist', () => {
	const PACK_TITLE = 'Test.Series.S01.1080p.WEB-DL.H264-GROUP';

	/**
	 * A ten-episode season, all aired, with five episodes missing: enough for
	 * the season pack phase, not enough for a complete-series search.
	 */
	async function insertSeriesWithHalfASeasonMissing(): Promise<{
		seriesId: string;
		missing: string[];
	}> {
		const seriesId = randomUUID();
		await testDb.db
			.insert(series)
			.values({ id: seriesId, tmdbId: 4712, title: 'Test Series', path: 'Test Series' });
		const rows = Array.from({ length: 10 }, (_, index) => ({
			id: randomUUID(),
			seriesId,
			seasonNumber: 1,
			episodeNumber: index + 1,
			airDate: '2020-01-01',
			monitored: true,
			hasFile: index >= 5
		}));
		await testDb.db.insert(episodes).values(rows);
		return { seriesId, missing: rows.filter((row) => !row.hasFile).map((row) => row.id) };
	}

	/**
	 * What the monitor has done when it searches again: the failed pack is on
	 * the blocklist of the series. The search finds that pack again and nothing
	 * else. An interactive search returns it flagged as rejected (pinned in
	 * searchorchestrator.cache.test.ts); an automatic one would already have
	 * dropped it, so handing it over there is the harder case.
	 */
	function theSearchFindsOnlyTheBlocklistedPack(seriesId: string): void {
		blocklistService.addToBlocklist(
			{ title: PACK_TITLE, protocol: 'usenet' },
			{ seriesId, reason: 'download_failed', message: 'Aborted, cannot be completed' }
		);
		mocks.searchEnhanced.mockImplementation(
			async (
				criteria: { season?: number; episode?: number },
				options: { searchSource: string }
			) => {
				// Only a search for the whole season finds something.
				if (criteria.season === undefined || criteria.episode !== undefined) {
					return { releases: [], rejectedCount: 0 };
				}
				const pack = createSearchRelease({
					title: PACK_TITLE,
					protocol: 'usenet',
					parsed: { resolution: '1080p', episode: { isSeasonPack: true, season: 1, seasons: [1] } }
				});
				const marker =
					options.searchSource === 'interactive'
						? { blocklisted: true, rejected: true, rejections: ['Blocklisted'] }
						: {};
				return { releases: [{ ...pack, ...marker }], rejectedCount: 0 };
			}
		);
	}

	/** The grab decides with the real blocklist stage and the real blocklist. */
	function theGrabAsksTheBlocklistStage(): void {
		const stage = new BlocklistStage();
		mocks.grab.mockImplementation(async (request: Partial<GrabDecisionContext>) => {
			const ctx = makeGrabDecisionContext(request);
			if (stage.isEnabled(ctx)) {
				const verdict = await stage.evaluate(ctx);
				if (!verdict.accepted) {
					return {
						success: false,
						decision: { accepted: false, reason: verdict.reason, ...verdict.details }
					};
				}
			}
			return createGrabResponse();
		});
	}

	it('is grabbed again, as a manual grab, by an interactive search', async () => {
		const { seriesId, missing } = await insertSeriesWithHalfASeasonMissing();
		theSearchFindsOnlyTheBlocklistedPack(seriesId);
		theGrabAsksTheBlocklistStage();

		const result = await searchOnAdd.searchBulkEpisodes(missing);

		// Nothing stood in the way: the pack phase does not look at the
		// blocklist or at the rejection, and the stage is off for a manual grab.
		expect(mocks.grab).toHaveBeenCalledTimes(1);
		expect(mocks.grab).toHaveBeenCalledWith(
			expect.objectContaining({
				release: expect.objectContaining({ title: PACK_TITLE }),
				target: expect.objectContaining({ type: 'season', seriesId, seasonNumber: 1 }),
				options: expect.objectContaining({ isAutomatic: false, skipBlocklist: false })
			})
		);
		expect(result.summary.grabbed).toBe(missing.length);
	});

	it('is refused by the blocklist stage when the search is automatic', async () => {
		const { seriesId, missing } = await insertSeriesWithHalfASeasonMissing();
		theSearchFindsOnlyTheBlocklistedPack(seriesId);
		theGrabAsksTheBlocklistStage();

		const result = await searchOnAdd.searchBulkEpisodes(missing, undefined, {
			searchSource: 'automatic'
		});

		expect(mocks.grab).toHaveBeenCalledWith(
			expect.objectContaining({
				release: expect.objectContaining({ title: PACK_TITLE }),
				target: expect.objectContaining({ type: 'season', seriesId, seasonNumber: 1 }),
				options: expect.objectContaining({ isAutomatic: true })
			})
		);
		const outcomes = await Promise.all(mocks.grab.mock.results.map((call) => call.value));
		expect(outcomes.length).toBeGreaterThan(0);
		for (const outcome of outcomes) {
			expect(outcome).toMatchObject({
				success: false,
				decision: { rejectionType: 'blocklisted' }
			});
		}
		expect(result.summary.grabbed).toBe(0);
	});
});
