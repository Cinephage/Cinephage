import { promises as dns } from 'node:dns';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GrabRequest, ResolvedContext } from '../grab-types.js';

const mocks = vi.hoisted(() => ({
	createMount: vi.fn(),
	getIndexerInstance: vi.fn()
}));

vi.mock('#lib/server/db/index.js', () => ({ db: {} }));
vi.mock('#lib/server/indexers/IndexerManager.js', () => ({
	getIndexerManager: async () => ({ getIndexerInstance: mocks.getIndexerInstance })
}));
vi.mock('#lib/server/streaming/nzb/index.js', () => ({
	getNzbMountManager: () => ({ createMount: mocks.createMount })
}));
vi.mock('#lib/server/streaming/index.js', () => ({
	strmService: {},
	getStreamingBaseUrl: vi.fn()
}));
vi.mock('#lib/server/streaming/usenet/UsenetStreamService.js', () => ({
	getUsenetStreamService: vi.fn()
}));
vi.mock('#lib/server/library/media-info.js', () => ({ mediaInfoService: {} }));
vi.mock('#lib/server/library/LibraryMediaEvents.js', () => ({ libraryMediaEvents: {} }));

const { NzbStreamingHandler } = await import('./NzbStreamingHandler.js');

// A literal public address: validated for real, without any DNS lookup.
const FIRST = 'http://93.184.216.34/get.nzb';
const NZB = '<?xml version="1.0"?><nzb/>';

/** URL -> redirect target or body. */
let routes: Record<string, { location?: string; body?: string }>;
let requested: string[];

/** Stands in for the network and, like fetch, follows (at most 20 hops) unless told not to. */
async function fakeFetch(input: string, init?: RequestInit): Promise<Response> {
	let url = input;
	for (let hop = 0; hop <= 20; hop++) {
		requested.push(url);
		const route = routes[url] ?? {};
		if (route.location === undefined) return new Response(route.body ?? NZB);
		if (init?.redirect === 'manual') {
			return new Response(null, { status: 302, headers: { location: route.location } });
		}
		url = new URL(route.location, url).toString();
	}
	throw new TypeError('fetch failed: redirect count exceeded');
}

function grab() {
	return new NzbStreamingHandler().handle(
		{
			release: { title: 'Film 2024', downloadUrl: FIRST, indexerId: 'indexer-1' },
			options: {}
		} as unknown as GrabRequest,
		{ movieId: 'movie-1', mediaType: 'movie' } as unknown as ResolvedContext
	);
}

describe('NzbStreamingHandler direct NZB fetch', () => {
	beforeEach(() => {
		routes = {};
		requested = [];
		vi.stubGlobal('fetch', vi.fn(fakeFetch));
		// Stop the grab once the fetched content has been handed over.
		mocks.createMount.mockReset().mockRejectedValue(new Error('stop here'));
		mocks.getIndexerInstance.mockReset().mockResolvedValue(null);
	});

	afterEach(() => {
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it.each([
		'http://127.0.0.1:8080/internal',
		'http://[::1]/internal',
		'http://169.254.169.254/latest/meta-data/',
		'http://localhost/internal'
	])('does not follow a redirect to %s', async (target) => {
		routes[FIRST] = { location: target };

		const result = await grab();

		expect(requested).toEqual([FIRST]);
		expect(mocks.createMount).not.toHaveBeenCalled();
		expect(result).toEqual({ success: false, error: 'Failed to fetch NZB content' });
	});

	it('does not follow a redirect to a name that resolves privately', async () => {
		vi.spyOn(dns, 'lookup').mockResolvedValue([{ address: '10.0.0.5', family: 4 }] as never);
		routes[FIRST] = { location: 'http://other.example/internal' };

		await grab();

		expect(requested).toEqual([FIRST]);
		expect(mocks.createMount).not.toHaveBeenCalled();
	});

	it('does not retry a redirect the indexer download refused without the check', async () => {
		mocks.getIndexerInstance.mockResolvedValue({
			downloadTorrent: async () => ({ success: false, error: 'Private/internal IP address' })
		});
		routes[FIRST] = { location: 'http://127.0.0.1/internal' };

		await grab();

		expect(requested).toEqual([FIRST]);
		expect(mocks.createMount).not.toHaveBeenCalled();
	});

	it('follows public redirects, relative ones included', async () => {
		routes[FIRST] = { location: '/moved.nzb' };
		routes['http://93.184.216.34/moved.nzb'] = { location: 'http://93.184.216.35/final.nzb' };
		routes['http://93.184.216.35/final.nzb'] = { body: NZB };

		await grab();

		expect(requested).toEqual([
			FIRST,
			'http://93.184.216.34/moved.nzb',
			'http://93.184.216.35/final.nzb'
		]);
		expect(mocks.createMount).toHaveBeenCalledWith(
			expect.objectContaining({ nzbContent: Buffer.from(NZB) })
		);
	});

	it('gives up after too many redirects', async () => {
		routes[FIRST] = { location: FIRST };

		const result = await grab();

		expect(requested).toHaveLength(6);
		expect(result).toEqual({ success: false, error: 'Failed to fetch NZB content' });
	});
});
