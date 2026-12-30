import { dirname, resolve } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { createTestDb, destroyTestDb, type TestDatabase } from '../../../../test/db-helper.js';
import { indexers, indexerStatus, type IndexerRecord } from '#lib/server/db/schema.js';
import type { IIndexer, SearchCriteria } from '../types';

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

const { claimDailyUsage, DailyLimitReachedError, getDailyUsage, resetDailyUsageCache } =
	await import('./daily-usage');
const { getPersistentStatusTracker } = await import('../status');
const { UnifiedIndexer } = await import('../runtime/UnifiedIndexer');
const { SearchOrchestrator } = await import('../search/SearchOrchestrator');
const { YamlDefinitionLoader } = await import('../loader/YamlDefinitionLoader');

const definitionPath = resolve('data/indexers/definitions/newznab.yaml');
const criteria: SearchCriteria = { searchType: 'movie', query: 'Dune' };

function seed(): string {
	const id = crypto.randomUUID();
	testDb.db
		.insert(indexers)
		.values({ id, name: 'Newznab', definitionId: 'newznab', baseUrl: `https://${id}.test` })
		.run();
	return id;
}

async function createIndexer(limits: {
	dailyRequestLimit?: number;
	dailyGrabLimit?: number;
}): Promise<InstanceType<typeof UnifiedIndexer>> {
	const loaded = await new YamlDefinitionLoader(dirname(definitionPath)).loadOne(definitionPath);
	const id = seed();
	return new UnifiedIndexer({
		record: {
			id,
			name: 'Newznab',
			definitionId: 'newznab',
			baseUrl: `https://${id}.test`,
			enabled: true,
			priority: 25,
			settings: null,
			...limits
		} as IndexerRecord,
		definition: loaded!.definition,
		settings: { apikey: 'key' }
	});
}

beforeEach(() => {
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime('2026-12-30T10:00:00Z');
	resetDailyUsageCache();
});
afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});
afterAll(() => destroyTestDb(testDb));

describe('daily usage', () => {
	it('refuses what goes past the limit and starts over at midnight UTC', () => {
		const id = seed();
		claimDailyUsage(id, 'requests', 2);
		claimDailyUsage(id, 'requests', 2);
		expect(() => claimDailyUsage(id, 'requests', 2)).toThrow(DailyLimitReachedError);
		// Requests and grabs are separate allowances.
		claimDailyUsage(id, 'grabs', 1);

		vi.setSystemTime('2026-12-30T23:59:59Z');
		expect(() => claimDailyUsage(id, 'requests', 2)).toThrow('Daily request limit of 2 reached');
		vi.setSystemTime('2026-12-31T00:00:00Z');
		claimDailyUsage(id, 'requests', 2);
		expect(getDailyUsage(id)).toEqual({ requests: 1, grabs: 0 });
	});

	it('keeps the count over a restart', () => {
		const id = seed();
		claimDailyUsage(id, 'requests', 5);
		claimDailyUsage(id, 'grabs', 5);
		resetDailyUsageCache();
		expect(getDailyUsage(id)).toEqual({ requests: 1, grabs: 1 });
	});

	it('is not overwritten when the health of the indexer is stored', async () => {
		const id = seed();
		claimDailyUsage(id, 'requests', 5);
		const tracker = getPersistentStatusTracker();
		await tracker.recordSuccess(id);
		await tracker.flush();
		const row = testDb.db.select().from(indexerStatus).where(eq(indexerStatus.indexerId, id)).get();
		expect(row).toMatchObject({ requestsToday: 1, totalRequests: 1 });
		await tracker.shutdown();
	});

	it('gives a place back once, and not to another day', () => {
		const id = seed();
		claimDailyUsage(id, 'requests', 5)();
		expect(getDailyUsage(id).requests).toBe(0);

		const giveBack = claimDailyUsage(id, 'requests', 5);
		vi.setSystemTime('2026-12-31T10:00:00Z');
		claimDailyUsage(id, 'requests', 5);
		giveBack();
		expect(getDailyUsage(id).requests).toBe(1);
	});

	it('counts nothing without a limit', () => {
		const id = seed();
		claimDailyUsage(id, 'requests', null);
		expect(getDailyUsage(id).requests).toBe(0);
	});
});

describe('an indexer with a daily limit', () => {
	const fetchMock = vi.fn<(url: string) => Promise<Response>>();
	beforeEach(() => {
		fetchMock.mockReset();
		fetchMock.mockImplementation(
			async () => new Response('<rss version="2.0"><channel></channel></rss>', { status: 200 })
		);
		vi.stubGlobal('fetch', fetchMock);
	});

	it('is not asked again once its requests are used up', async () => {
		const indexer = await createIndexer({ dailyRequestLimit: 1 });
		await indexer.search(criteria).catch(() => {});
		expect(indexer.isDailyLimitReached('requests')).toBe(true);
		const sent = fetchMock.mock.calls.length;

		await expect(indexer.search(criteria)).rejects.toThrow(DailyLimitReachedError);
		expect(sent).toBe(1);
		expect(fetchMock).toHaveBeenCalledTimes(sent);
	});

	it('counts every attempt of a request that is repeated', async () => {
		fetchMock.mockImplementation(async () => new Response('', { status: 503 }));
		const indexer = await createIndexer({ dailyRequestLimit: 2 });
		await expect(indexer.search(criteria)).rejects.toThrow(DailyLimitReachedError);
		expect(fetchMock).toHaveBeenCalledTimes(2);
	}, 20_000);

	it('is skipped by searches, and by automatic ones when only grabs are used up', async () => {
		const indexer = await createIndexer({ dailyRequestLimit: 1, dailyGrabLimit: 1 });
		const orchestrator = new SearchOrchestrator() as unknown as {
			filterIndexers(
				list: IIndexer[],
				criteria: SearchCriteria,
				options: Record<string, unknown>
			): { eligible: IIndexer[]; rejected: { reason: string }[] };
		};
		const reasons = (searchSource: string) =>
			orchestrator
				.filterIndexers([indexer], criteria, { searchSource })
				.rejected.map((entry) => entry.reason);

		expect(reasons('automatic')).toEqual([]);
		claimDailyUsage(indexer.id, 'grabs', 1);
		expect(reasons('automatic')).toEqual(['dailyLimit']);
		expect(reasons('interactive')).toEqual([]);
		claimDailyUsage(indexer.id, 'requests', 1);
		expect(reasons('interactive')).toEqual(['dailyLimit']);
	});

	it('refuses a grab past the limit and does not count a failed one', async () => {
		const indexer = await createIndexer({ dailyGrabLimit: 1 });
		const fetchDownload = vi.spyOn(
			indexer as unknown as { fetchDownload(): Promise<{ success: boolean }> },
			'fetchDownload'
		);
		const url = `${indexer.baseUrl}/api?t=get&id=1`;

		fetchDownload.mockResolvedValueOnce({ success: false });
		await indexer.downloadTorrent(url);
		fetchDownload.mockResolvedValue({ success: true });
		expect(await indexer.downloadTorrent(url)).toMatchObject({ success: true });

		expect(await indexer.downloadTorrent(url)).toEqual({
			success: false,
			error: 'Daily grab limit of 1 reached',
			dailyLimitReached: true
		});
		expect(fetchDownload).toHaveBeenCalledTimes(2);
		// A magnet link does not need the indexer.
		expect(await indexer.downloadTorrent('magnet:?xt=urn:btih:abc')).toMatchObject({
			success: true
		});
	});
});
