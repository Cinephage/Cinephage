import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { GrabRequest, ResolvedContext } from '../grab-types.js';

const { downloadTorrent, fetchDirectly } = vi.hoisted(() => ({
	downloadTorrent: vi.fn(),
	fetchDirectly: vi.fn()
}));

vi.mock('#lib/server/indexers/IndexerManager.js', () => ({
	getIndexerManager: async () => ({ getIndexerInstance: async () => ({ downloadTorrent }) })
}));
vi.mock('#lib/server/http/ssrf-protection.js', async (original) => ({
	...(await original<object>()),
	fetchFollowingRedirects: fetchDirectly
}));

const { NzbStreamingHandler } = await import('./NzbStreamingHandler');

const grab = () =>
	new NzbStreamingHandler().handle(
		{
			release: {
				title: 'Dune.2021.1080p.WEB-DL.H264-GRP',
				downloadUrl: 'https://indexer.test/api?t=get&id=1',
				indexerId: 'indexer-1'
			},
			options: {}
		} as unknown as GrabRequest,
		{ mediaType: 'movie', movieId: 'movie-1' } as unknown as ResolvedContext
	);

describe('NzbStreamingHandler and the daily grab limit', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		fetchDirectly.mockResolvedValue({ response: new Response(null, { status: 404 }) });
	});

	it('does not fetch the NZB directly once the limit is used up', async () => {
		downloadTorrent.mockResolvedValue({
			success: false,
			error: 'Daily grab limit of 1 reached',
			dailyLimitReached: true
		});

		expect(await grab()).toEqual({
			success: false,
			error: 'Failed to fetch NZB: Daily grab limit of 1 reached'
		});
		expect(fetchDirectly).not.toHaveBeenCalled();
	});

	it('still tries the link itself after another failure', async () => {
		downloadTorrent.mockResolvedValue({ success: false, error: 'HTTP 500' });

		await grab();
		expect(fetchDirectly).toHaveBeenCalledOnce();
	});
});
