/**
 * The release feed's two halves in the orchestrator: fetching the newest
 * releases like a search, and searching among releases that were fetched before.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMockIndexer } from '../../../../test/fixtures/indexers.js';
import { RequestFailedError } from '../http/IndexerHttp';
import type { IIndexer, ReleaseResult, SearchCriteria } from '../types';
import { SearchOrchestrator } from './SearchOrchestrator';

const mocks = vi.hoisted(() => ({
	blocked: vi.fn(),
	enrich: vi.fn(),
	status: {
		getStatusSync: vi.fn(),
		canUse: vi.fn(),
		recordSuccess: vi.fn(),
		recordFailure: vi.fn(),
		recordQuotaExceeded: vi.fn()
	}
}));

vi.mock('#lib/server/db/index.js', () => ({
	db: {
		select: () => ({ from: () => ({ where: () => ({ get: async () => undefined }) }) }),
		query: {
			movies: { findFirst: async () => ({ id: 'movie-1' }) },
			series: { findFirst: async () => undefined }
		}
	}
}));
vi.mock('#lib/server/blocklist/BlocklistService.js', () => ({
	blocklistService: { getBlockedIdentifiers: mocks.blocked }
}));
vi.mock('#lib/server/tmdb.js', () => ({
	tmdb: { getMovieExternalIds: async () => ({}), getTvExternalIds: async () => ({}) }
}));
vi.mock('../../quality', async (importOriginal) => ({
	...(await importOriginal<Record<string, unknown>>()),
	releaseEnricher: { enrich: mocks.enrich }
}));
vi.mock('../status', () => ({ getPersistentStatusTracker: () => mocks.status }));
vi.mock('../features.js', async (importOriginal) => {
	const actual = await importOriginal<typeof import('../features')>();
	return {
		...actual,
		getFeaturesByIndexerId: async (ids: string[]) =>
			new Map(
				ids.map((id) => [
					id,
					{ ...actual.NO_INDEXER_FEATURES, newestReleases: !id.startsWith('plain') }
				])
			)
	};
});

function buildIndexer(id: string, overrides: Record<string, unknown> = {}) {
	const search = vi.fn(async (_criteria: SearchCriteria): Promise<ReleaseResult[]> => []);
	const indexer = createMockIndexer({
		id,
		name: id,
		baseUrl: `https://${id}.example.test`,
		capabilities: {
			search: { available: true, supportedParams: ['q'] },
			movieSearch: { available: true, supportedParams: ['q'] },
			tvSearch: { available: true, supportedParams: ['q'] },
			categories: new Map([
				[2000, 'Movies'],
				[5000, 'TV']
			]),
			limitMax: 100
		},
		search: search as unknown as (...args: unknown[]) => unknown,
		...overrides
	}) as unknown as IIndexer;
	return { indexer, search };
}

function release(title: string, overrides: Partial<ReleaseResult> = {}): ReleaseResult {
	return {
		guid: title,
		title,
		downloadUrl: `https://example.test/${title}`,
		publishDate: new Date(),
		size: 4_000_000_000,
		indexerId: 'feed',
		indexerName: 'feed',
		protocol: 'torrent',
		categories: [2040],
		...overrides
	};
}

beforeEach(() => {
	vi.clearAllMocks();
	mocks.status.getStatusSync.mockReturnValue({ isEnabled: true, priority: 7 });
	mocks.status.canUse.mockReturnValue(true);
	mocks.blocked.mockResolvedValue({ blockedHashes: new Set(), blockedTitles: new Set() });
	mocks.enrich.mockImplementation(async (releases: ReleaseResult[]) => ({
		releases: releases.map((r) => ({ ...r, totalScore: 1, rejected: false, rejections: [] })),
		rejectedCount: 0,
		enrichTimeMs: 0
	}));
});

describe('SearchOrchestrator.fetchNewestReleases', () => {
	it('asks once for the newest releases and records the status like a search', async () => {
		const { indexer, search } = buildIndexer('feed');
		search.mockResolvedValue([release('The.Example.2020.1080p.WEB-DL-GRP')]);

		const results = await new SearchOrchestrator().fetchNewestReleases([indexer], { offset: 100 });

		expect(search).toHaveBeenCalledOnce();
		expect(search.mock.calls[0][0]).toMatchObject({
			searchType: 'basic',
			query: '',
			newest: true,
			limit: 100,
			offset: 100
		});
		expect(results).toMatchObject([{ indexerId: 'feed' }]);
		expect(results[0].results).toMatchObject([{ indexerPriority: 7 }]);
		expect(mocks.status.recordSuccess).toHaveBeenCalledWith('feed', expect.any(Number));
	});

	it('passes on how many entries the answers of each indexer held', async () => {
		const [one, other, silent] = ['one', 'other', 'silent'].map((id) => buildIndexer(id));
		const found = [release('The.Example.2020.1080p.WEB-DL-GRP')];
		one.search.mockImplementation(
			async (criteria) => (criteria.onEntries?.(2), criteria.onEntries?.(1), found)
		);
		other.search.mockImplementation(async (criteria) => (criteria.onEntries?.(1), found));
		silent.search.mockResolvedValue(found);

		const results = await new SearchOrchestrator().fetchNewestReleases([
			one.indexer,
			other.indexer,
			silent.indexer
		]);

		expect(results.map(({ indexerId, entries }) => [indexerId, entries])).toEqual([
			['one', 3],
			['other', 1],
			['silent', undefined]
		]);
	});

	it('is never answered from a cache', async () => {
		const { indexer, search } = buildIndexer('feed');
		search.mockResolvedValue([release('The.Example.2020.1080p.WEB-DL-GRP')]);
		const orchestrator = new SearchOrchestrator();

		await orchestrator.fetchNewestReleases([indexer]);
		await orchestrator.fetchNewestReleases([indexer]);

		expect(search).toHaveBeenCalledTimes(2);
	});

	it('asks for no more than the indexer allows', async () => {
		const { indexer, search } = buildIndexer('feed');
		indexer.capabilities.limitMax = 2;

		await new SearchOrchestrator().fetchNewestReleases([indexer]);

		expect(search.mock.calls[0][0].limit).toBe(2);
	});

	it('tells a failed indexer from an empty page and records the failure', async () => {
		const failing = buildIndexer('feed-failing');
		failing.search.mockRejectedValue(new Error('HTTP 500'));
		const exhausted = buildIndexer('feed-exhausted');
		exhausted.search.mockRejectedValue(new RequestFailedError('Request limit reached', 600_000));
		const empty = buildIndexer('feed-empty');

		const results = await new SearchOrchestrator().fetchNewestReleases([
			failing.indexer,
			exhausted.indexer,
			empty.indexer
		]);

		expect(results.map((result) => result.error)).toEqual([
			'HTTP 500',
			'Request limit reached',
			undefined
		]);
		expect(mocks.status.recordFailure).toHaveBeenCalledWith('feed-failing', 'HTTP 500');
		expect(mocks.status.recordQuotaExceeded).toHaveBeenCalledWith(
			'feed-exhausted',
			'Request limit reached',
			600_000
		);
	});

	it('leaves out every indexer that is not suitable', async () => {
		mocks.status.canUse.mockImplementation((id: string) => id !== 'feed-in-backoff');
		const all = [
			buildIndexer('feed'),
			buildIndexer('feed-streaming', { protocol: 'streaming' }),
			buildIndexer('feed-manual-only', { enableAutomaticSearch: false }),
			buildIndexer('feed-music-only', { additionalCategories: [3010] }),
			buildIndexer('feed-in-backoff'),
			buildIndexer('plain')
		];

		const results = await new SearchOrchestrator().fetchNewestReleases(all.map((i) => i.indexer));

		expect(results.map((result) => result.indexerId)).toEqual(['feed']);
		expect(all.map((i) => i.search.mock.calls.length)).toEqual([1, 0, 0, 0, 0, 0]);
	});

	it('leaves out an indexer whose release feed is switched off', async () => {
		const off = buildIndexer('off', { enableReleaseFeed: false });
		const on = buildIndexer('on', { enableReleaseFeed: true });

		await new SearchOrchestrator().fetchNewestReleases([off.indexer, on.indexer]);

		expect(off.search).not.toHaveBeenCalled();
		expect(on.search).toHaveBeenCalledOnce();
	});

	it('asks only the named indexers', async () => {
		const first = buildIndexer('feed-1');
		const second = buildIndexer('feed-2');

		await new SearchOrchestrator().fetchNewestReleases([first.indexer, second.indexer], {
			indexerIds: ['feed-2']
		});

		expect(first.search).not.toHaveBeenCalled();
		expect(second.search).toHaveBeenCalledOnce();
	});
});

describe('SearchOrchestrator.searchEnhanced with candidates', () => {
	const movie: SearchCriteria = {
		searchType: 'movie',
		query: 'The Example',
		searchTitles: ['The Example'],
		tmdbId: 42,
		imdbId: 'tt1234567',
		year: 2020
	};
	const GOOD = 'The.Example.2020.1080p.WEB-DL.H264-GRP';

	async function searchAmong(
		candidates: ReleaseResult[],
		options: Parameters<SearchOrchestrator['searchEnhanced']>[2] = {},
		orchestrator = new SearchOrchestrator()
	) {
		const indexers = [
			buildIndexer('feed'),
			buildIndexer('other'),
			buildIndexer('usenet', { protocol: 'usenet' }),
			buildIndexer('manual-only', { enableAutomaticSearch: false })
		];
		const result = await orchestrator.searchEnhanced(
			indexers.map((i) => i.indexer),
			movie,
			{ searchSource: 'automatic', ...options, candidates }
		);
		for (const { search } of indexers) expect(search).not.toHaveBeenCalled();
		return result.releases.map((r) => `${r.indexerId}: ${r.title}`);
	}

	it('evaluates the candidates without asking an indexer', async () => {
		expect(await searchAmong([release(GOOD)])).toEqual([`feed: ${GOOD}`]);
		// Scored with the settings of the indexer it came from, like a search result.
		expect(mocks.enrich.mock.calls[0][1].indexerConfigs.get('feed')).toMatchObject({ id: 'feed' });
	});

	it('neither fills nor reads a cache', async () => {
		const orchestrator = new SearchOrchestrator();
		const options = { searchSource: 'interactive' as const, useCache: true };
		const { indexer, search } = buildIndexer('feed');
		search.mockResolvedValue([release(GOOD)]);
		const withCandidates = () =>
			orchestrator.searchEnhanced([indexer], movie, { ...options, candidates: [] });

		await withCandidates();
		await orchestrator.searchEnhanced([indexer], movie, options);
		expect(search).toHaveBeenCalled();

		expect(await withCandidates()).toMatchObject({
			releases: [],
			indexerResults: [],
			fromCache: false
		});
	});

	it('drops another title and a blocklisted release', async () => {
		mocks.blocked.mockResolvedValue({
			blockedHashes: new Set(),
			blockedTitles: new Set(['The.Example.2020.720p.WEB-DL.H264-BAD'])
		});

		const kept = await searchAmong([
			release('Unrelated.Title.2020.1080p.WEB-DL.H264-GRP'),
			release('The.Example.2020.720p.WEB-DL.H264-BAD'),
			release(GOOD)
		]);

		expect(kept).toEqual([`feed: ${GOOD}`]);
	});

	it.each([
		['is not on the allowlist of the profile', 'other'],
		['has another protocol than the search wants', 'usenet'],
		['is not enabled for automatic search', 'manual-only'],
		['no longer exists', 'gone']
	])('leaves out candidates of an indexer that %s', async (_why, indexerId) => {
		const options = {
			allowedIndexerIds: ['feed', 'usenet', 'manual-only', 'gone'],
			protocolFilter: ['torrent']
		};

		expect(await searchAmong([release(GOOD, { indexerId })], options)).toEqual([]);
		expect(await searchAmong([release(GOOD)], options)).toEqual([`feed: ${GOOD}`]);
	});

	it('keeps the candidates of an indexer that is in back-off by now', async () => {
		mocks.status.canUse.mockReturnValue(false);

		expect(await searchAmong([release(GOOD)])).toEqual([`feed: ${GOOD}`]);
	});
});
