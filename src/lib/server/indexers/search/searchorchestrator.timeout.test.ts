import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SearchOrchestrator } from './SearchOrchestrator';
import type { IIndexer, IndexerSearchResult, ReleaseResult, SearchCriteria } from '../types';
import { createMockIndexer } from '../../../../test/fixtures/indexers.js';
import {
	getRateLimitRegistry,
	resetHostRateLimiter,
	resetRateLimitRegistry
} from '../ratelimit/index.js';

function release(guid: string, title: string): ReleaseResult {
	return {
		guid,
		title,
		downloadUrl: `https://example.test/${guid}`,
		publishDate: new Date(),
		size: 0,
		indexerId: 'slow',
		indexerName: 'Slow',
		protocol: 'torrent',
		categories: []
	};
}

function indexer(search: (criteria: SearchCriteria) => Promise<ReleaseResult[]>): IIndexer {
	return createMockIndexer({
		id: 'slow',
		name: 'Slow',
		baseUrl: 'https://example.test',
		capabilities: {
			search: { available: true, supportedParams: ['q'] },
			tvSearch: { available: true, supportedParams: ['q', 'season', 'ep'] },
			movieSearch: { available: true, supportedParams: ['q', 'year'] },
			categories: new Map(),
			searchFormats: { episode: ['standard', 'european'] }
		} as unknown as Record<string, unknown>,
		search: search as unknown as (...args: unknown[]) => unknown
	}) as unknown as IIndexer;
}

const criteria: SearchCriteria = { searchType: 'tv', query: 'My Show', season: 1, episode: 2 };

describe('SearchOrchestrator.searchIndexer when the time runs out', () => {
	const statusTracker = {
		recordSuccess: vi.fn(async () => undefined),
		recordFailure: vi.fn(async () => undefined),
		recordQuotaExceeded: vi.fn(async () => undefined),
		getStatusSync: vi.fn(() => ({ priority: 25 }))
	};

	function searchIndexer(target: IIndexer): Promise<IndexerSearchResult> {
		const orchestrator = new SearchOrchestrator() as unknown as {
			statusTracker: typeof statusTracker;
			searchIndexer(
				indexer: IIndexer,
				criteria: SearchCriteria,
				timeout: number,
				tiered: boolean
			): Promise<IndexerSearchResult>;
		};
		orchestrator.statusTracker = statusTracker;
		return orchestrator.searchIndexer(target, criteria, 30_000, true);
	}

	beforeEach(() => {
		resetRateLimitRegistry();
		resetHostRateLimiter();
		vi.clearAllMocks();
		vi.useFakeTimers();
	});
	afterEach(() => vi.useRealTimers());

	it('keeps what the other requests of the search found', async () => {
		const search = searchIndexer(
			indexer(async (vc) => {
				const format = (vc as { preferredEpisodeFormat?: string }).preferredEpisodeFormat;
				if (format === 'standard') return [release('1', 'My.Show.S01E02.1080p.WEB-GRP')];
				if (format === 'european') return [release('1', 'My.Show.S01E02.1080p.WEB-GRP')];
				return new Promise(() => {});
			})
		);
		await vi.advanceTimersByTimeAsync(30_000);

		const result = await search;
		expect(result.error).toBeUndefined();
		expect(result.results.map((r) => r.guid)).toEqual(['1']);
		expect(statusTracker.recordSuccess).not.toHaveBeenCalled();
		expect(statusTracker.recordFailure).not.toHaveBeenCalled();
	});

	it('reports the timeout when nothing came in', async () => {
		const search = searchIndexer(indexer(() => new Promise(() => {})));
		await vi.advanceTimersByTimeAsync(30_000);

		const result = await search;
		expect(result.error).toBe('Search timeout after 30000ms');
		expect(result.results).toEqual([]);
	});

	it('takes no request slot for the search itself', async () => {
		await searchIndexer(indexer(async () => []));
		expect(getRateLimitRegistry().get('slow').getCurrentCount()).toBe(0);
	});
});
