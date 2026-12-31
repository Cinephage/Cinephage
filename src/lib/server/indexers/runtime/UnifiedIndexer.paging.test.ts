import { dirname, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IndexerRecord } from '#lib/server/db/schema.js';
import { YamlDefinitionLoader } from '../loader/YamlDefinitionLoader';
import { getHostRateLimiter, getRateLimitRegistry } from '../ratelimit';
import { DEFAULT_CAPABILITIES } from '../newznab/NewznabCapabilitiesProvider';
import type { IIndexer, ReleaseResult, SearchCriteria } from '../types';

// The real HTTP client runs, so every request is counted as it is in the app.
const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();

vi.mock('../status', () => ({
	getPersistentStatusTracker: () => ({
		initialize: vi.fn(),
		recordSuccess: vi.fn(),
		recordFailure: vi.fn(),
		getStatusSync: () => ({ priority: 25 })
	})
}));

import { SearchOrchestrator } from '../search/SearchOrchestrator';
import { UnifiedIndexer } from './UnifiedIndexer';

const definitionPath = resolve('data/indexers/definitions/newznab.yaml');

async function createNewznabIndexer(
	options: { maxLimit?: number; perMinute?: number | null } = {}
) {
	const loaded = await new YamlDefinitionLoader(dirname(definitionPath)).loadOne(definitionPath);
	const id = crypto.randomUUID();
	const record: IndexerRecord = {
		id,
		name: 'Newznab',
		definitionId: 'newznab',
		// A host per test: the host rate limiter is shared by the whole process.
		baseUrl: `https://${id}.test`,
		isBuiltIn: false,
		enabled: true,
		upstreamEnabled: null,
		orphaned: false,
		alternateUrls: null,
		priority: 25,
		enableAutomaticSearch: true,
		enableInteractiveSearch: true,
		enableReleaseFeed: true,
		settings: null,
		protocolSettings: null,
		cachedCategories: null,
		additionalCategories: null,
		rateLimitPerMinute: null,
		dailyRequestLimit: null,
		dailyGrabLimit: null,
		createdAt: null,
		updatedAt: null
	};
	return new UnifiedIndexer({
		record,
		definition: loaded!.definition,
		settings: { apikey: 'secret-key' },
		rateLimit:
			options.perMinute === null
				? undefined
				: { requests: options.perMinute ?? 100, periodMs: 60_000 },
		liveCapabilities: options.maxLimit
			? { ...DEFAULT_CAPABILITIES, limits: { default: 100, max: options.maxLimit } }
			: undefined
	});
}

function resultPage(from: number, count: number): string {
	const items = Array.from({ length: count }, (_, i) => {
		const n = from + i;
		return `<item><title>The.Example.2020.1080p.WEB-DL-G${n}</title><guid>guid-${n}</guid>
<link>https://newznab.example.test/getnzb/${n}.nzb</link>
<pubDate>Mon, 06 Oct 2025 12:00:00 +0000</pubDate>
<enclosure url="https://newznab.example.test/getnzb/${n}.nzb" length="1000" type="application/x-nzb"/></item>`;
	});
	return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:newznab="http://www.newznab.com/DTD/2010/feeds/attributes/"><channel>${items.join('')}</channel></rss>`;
}

function answer(body: string, status = 200, headers?: HeadersInit) {
	return new Response(body, { status, headers });
}

/** A server holding `total` results that honours limit and offset. */
function serveResults(total: number) {
	fetchMock.mockImplementation(async (url) => {
		const params = new URL(url).searchParams;
		const limit = Number(params.get('limit'));
		const offset = Number(params.get('offset') ?? 0);
		return answer(resultPage(offset, Math.max(0, Math.min(limit, total - offset))));
	});
}

function requestedParams(): URLSearchParams[] {
	return fetchMock.mock.calls.map(([url]) => new URL(url).searchParams);
}

const movie: SearchCriteria = { searchType: 'movie', query: 'The Example', imdbId: 'tt1234567' };

describe('UnifiedIndexer result paging (newznab definition)', () => {
	beforeEach(() => {
		fetchMock.mockReset();
		vi.stubGlobal('fetch', fetchMock);
	});

	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it('requests the second page of a movie search after a full first page', async () => {
		serveResults(118);
		const indexer = await createNewznabIndexer();

		const releases = await indexer.search(movie);

		expect(releases).toHaveLength(118);
		const [first, second, ...rest] = requestedParams();
		expect(rest).toHaveLength(0);
		expect(first.has('offset')).toBe(false);
		expect(second.get('offset')).toBe('100');
		second.delete('offset');
		expect(second.toString()).toBe(first.toString());
	});

	it('pages a generic search too', async () => {
		serveResults(118);
		const indexer = await createNewznabIndexer();

		const releases = await indexer.search({ searchType: 'basic', query: 'The Example' });

		expect(releases).toHaveLength(118);
		expect(requestedParams().map((params) => params.get('t'))).toEqual(['search', 'search']);
	});

	it('sends one request when the first page is not full', async () => {
		serveResults(99);
		const indexer = await createNewznabIndexer();

		expect(await indexer.search(movie)).toHaveLength(99);
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it('stops at the page limit of the definition', async () => {
		serveResults(1000);
		const indexer = await createNewznabIndexer();

		expect(await indexer.search(movie)).toHaveLength(200);
		expect(fetchMock).toHaveBeenCalledTimes(2);
	});

	it('uses the page size from the server capabilities as the offset', async () => {
		serveResults(300);
		const indexer = await createNewznabIndexer({ maxLimit: 250 });

		expect(await indexer.search(movie)).toHaveLength(300);
		expect(requestedParams().map((params) => params.get('offset'))).toEqual([null, '250']);
	});

	it('pages a TV search, and only after a full page', async () => {
		const season: SearchCriteria = { searchType: 'tv', query: 'My Show', tvdbId: 1, season: 1 };

		serveResults(118);
		expect(await (await createNewznabIndexer()).search(season)).toHaveLength(118);
		expect(requestedParams().map((params) => params.get('t'))).toEqual(['tvsearch', 'tvsearch']);

		fetchMock.mockClear();
		serveResults(99);
		expect(await (await createNewznabIndexer()).search(season)).toHaveLength(99);
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it('drops the repeated page of a server that ignores the offset', async () => {
		fetchMock.mockImplementation(async () => answer(resultPage(0, 100)));
		const indexer = await createNewznabIndexer();

		expect(await indexer.search(movie)).toHaveLength(100);
		expect(fetchMock).toHaveBeenCalledTimes(2);
	});

	it('keeps the first page when the second one fails', async () => {
		fetchMock
			.mockResolvedValueOnce(answer(resultPage(0, 100)))
			// A further page is not retried, whatever the server asks to wait.
			.mockResolvedValueOnce(answer('', 503, { 'Retry-After': '30' }));
		const indexer = await createNewznabIndexer();

		expect(await indexer.search(movie)).toHaveLength(100);
		expect(fetchMock).toHaveBeenCalledTimes(2);
	});

	it('counts every page against the request limits', async () => {
		serveResults(118);
		const indexer = await createNewznabIndexer();

		await indexer.search(movie);

		expect(getRateLimitRegistry().get(indexer.id).getCurrentCount()).toBe(2);
		expect(getHostRateLimiter().getLimiterForUrl(indexer.baseUrl).getCurrentCount()).toBe(2);
	});

	it('does not request the second page once the search is cancelled', async () => {
		const controller = new AbortController();
		fetchMock.mockImplementation(async () => {
			controller.abort();
			return answer(resultPage(0, 100));
		});
		const indexer = await createNewznabIndexer();

		await indexer.search({ ...movie, signal: controller.signal });

		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it.each([
		[1, 100],
		[13, 100],
		[14, 118]
	])('at %i requests a minute returns %i releases', async (perMinute, count) => {
		// After the first page, 13 places have to be free for a further one.
		serveResults(118);
		const indexer = await createNewznabIndexer({ perMinute });

		expect(await indexer.search(movie)).toHaveLength(count);
	});

	it('pages with the request delay of the definition', async () => {
		serveResults(118);
		const indexer = await createNewznabIndexer({ perMinute: null });

		expect(await indexer.search(movie)).toHaveLength(118);
	});
});

describe('further result pages and the search timeout', () => {
	const SEARCH_TIMEOUT_MS = 30_000;

	beforeEach(() => {
		fetchMock.mockReset();
		vi.stubGlobal('fetch', fetchMock);
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllGlobals();
	});

	/** Answers after `ms`, or never when the time is Infinity; ignores the abort signal. */
	function answerAfter(ms: number, body: string) {
		return new Promise<Response>((resolve) => {
			if (Number.isFinite(ms)) setTimeout(() => resolve(answer(body)), ms);
		});
	}

	/** Runs the search with the real tiering and timeout; returns results and duration. */
	async function searchWithTimeout(criteria: SearchCriteria) {
		const indexer = await createNewznabIndexer();
		const orchestrator = new SearchOrchestrator() as unknown as {
			searchIndexer(
				indexer: IIndexer,
				criteria: SearchCriteria,
				timeout: number,
				useTieredSearch: boolean
			): Promise<{ results: ReleaseResult[]; error?: string }>;
		};
		const start = Date.now();
		let durationMs = 0;
		const pending = orchestrator
			.searchIndexer(indexer, criteria, SEARCH_TIMEOUT_MS, true)
			.then((result) => {
				durationMs = Date.now() - start;
				return result;
			});
		await vi.advanceTimersByTimeAsync(2 * SEARCH_TIMEOUT_MS);
		return { ...(await pending), durationMs };
	}

	it.each([
		['is slower than the search timeout', SEARCH_TIMEOUT_MS + 5_000],
		['never answers', Infinity]
	])('returns the first page when the second one %s', async (_case, secondPageMs) => {
		fetchMock
			.mockImplementationOnce(() => answerAfter(100, resultPage(0, 100)))
			.mockImplementationOnce(() => answerAfter(secondPageMs, resultPage(100, 18)));

		const { results, error, durationMs } = await searchWithTimeout(movie);

		expect(error).toBeUndefined();
		expect(results).toHaveLength(100);
		expect(fetchMock).toHaveBeenCalledTimes(2);
		expect(durationMs).toBeLessThan(11_000);
	});

	it('does not ask for a second page that would end after the search timeout', async () => {
		fetchMock.mockImplementation(() => answerAfter(25_000, resultPage(0, 100)));

		const { results, error } = await searchWithTimeout(movie);

		expect(error).toBeUndefined();
		expect(results).toHaveLength(100);
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it('leaves time for a long title search on a slow server', async () => {
		// Every page is full and takes 5 s, and only the last title finds the show.
		// That takes 25 s without paging, so any further page would cost the results.
		fetchMock.mockImplementation((url) => {
			const params = new URL(url).searchParams;
			const found = params.get('q')?.startsWith('Third Title') && !params.has('season');
			const page = resultPage(Number(params.get('offset') ?? 0), 100)
				.replaceAll('The.Example.2020', found ? 'Third.Title.S01E05' : 'Unrelated.S01E05')
				.replaceAll('guid-', `guid-${found}-`);
			return answerAfter(5_000, page);
		});

		const { results, error } = await searchWithTimeout({
			searchType: 'tv',
			query: 'My Show',
			searchTitles: ['My Show', 'Second Title', 'Third Title'],
			tvdbId: 1,
			season: 1,
			episode: 5
		});

		expect(error).toBeUndefined();
		expect(results.some((release) => release.title.startsWith('Third.Title'))).toBe(true);
	});

	it('gives a further page ten seconds without a search deadline', async () => {
		const indexer = await createNewznabIndexer();
		fetchMock
			.mockResolvedValueOnce(answer(resultPage(0, 100)))
			.mockImplementationOnce(() => answerAfter(Infinity, ''));

		const pending = indexer.search(movie);
		await vi.advanceTimersByTimeAsync(10_000);

		expect(await pending).toHaveLength(100);
		expect(fetchMock.mock.calls[1][1]?.signal?.aborted).toBe(true);
	});
});
