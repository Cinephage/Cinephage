import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createMockIndexer } from '../../../../test/fixtures/indexers.js';
import type { IIndexer, ReleaseResult, SearchCriteria } from '../types';
import { SearchOrchestrator } from './SearchOrchestrator';
import { TitleSearches } from './title-searches';

const release = { guid: '1', title: 'My Show Integrale' } as ReleaseResult;
const search = vi.fn(async (_criteria: SearchCriteria) => [release]);

const tracker = createMockIndexer({
	id: 'tracker',
	name: 'Tracker',
	baseUrl: 'https://example.test',
	capabilities: {
		search: { available: true, supportedParams: ['q'] },
		tvSearch: { available: true, supportedParams: ['q', 'season', 'ep'] },
		movieSearch: { available: true, supportedParams: ['q'] },
		categories: new Map(),
		searchFormats: { episode: ['standard'] }
	} as unknown as Record<string, unknown>,
	search: search as unknown as (...args: unknown[]) => unknown
}) as unknown as IIndexer;

const byTitle: SearchCriteria = { searchType: 'tv', searchSource: 'automatic', query: 'My Show' };

beforeEach(() => {
	vi.useFakeTimers();
	search.mockClear();
	search.mockImplementation(async () => [release]);
});
afterEach(() => {
	vi.useRealTimers();
});

it('asks once for all the episodes of a series', async () => {
	const orchestrator = new SearchOrchestrator() as unknown as {
		executeMultiTitleTextSearch(i: IIndexer, c: SearchCriteria): Promise<ReleaseResult[]>;
	};
	for (const episode of [1, 2, 3]) {
		const found = await orchestrator.executeMultiTitleTextSearch(tracker, {
			...byTitle,
			season: 1,
			episode
		});
		expect(found.map(({ guid }) => guid)).toEqual(['1']);
	}

	const asked = search.mock.calls.map(([c]) => ('episode' in c && c.episode) || 'title');
	expect(asked.sort()).toEqual([1, 2, 3, 'title']);
});

it('asks again after a while, and for anything else', async () => {
	const searches = new TitleSearches();
	await searches.search(tracker, byTitle);
	await searches.search(tracker, {
		...byTitle,
		searchTitles: ['My Show'],
		indexerIds: ['a'],
		// Every search has its own, also when it asks for the same.
		deadline: Date.now() + 30_000
	});
	expect(search).toHaveBeenCalledTimes(1);

	await searches.search(tracker, { ...byTitle, isAnime: true });
	await searches.search(tracker, { ...byTitle, query: 'Other Show' });
	await searches.search({ ...tracker, id: 'other', search: tracker.search } as IIndexer, byTitle);
	expect(search).toHaveBeenCalledTimes(4);

	vi.advanceTimersByTime(16 * 60_000);
	await searches.search(tracker, byTitle);
	expect(search).toHaveBeenCalledTimes(5);
});

it('always asks when someone searches by hand', async () => {
	const searches = new TitleSearches();
	await searches.search(tracker, { ...byTitle, searchSource: 'interactive' });
	await searches.search(tracker, { ...byTitle, searchSource: 'interactive' });
	expect(search).toHaveBeenCalledTimes(2);
});

it('does not keep a failure or the answer of a cancelled search', async () => {
	const searches = new TitleSearches();
	search.mockRejectedValueOnce(new Error('down'));
	await expect(searches.search(tracker, byTitle)).rejects.toThrow('down');

	await searches.search(tracker, { ...byTitle, signal: AbortSignal.abort() });
	await searches.search(tracker, byTitle);
	expect(search).toHaveBeenCalledTimes(3);
});

it('keeps its answer apart from what a search makes of it', async () => {
	const searches = new TitleSearches();
	const [first] = await searches.search(tracker, byTitle);
	first.title = 'changed';
	expect((await searches.search(tracker, byTitle))[0].title).not.toBe('changed');
});
