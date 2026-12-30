import { beforeEach, describe, expect, it, vi } from 'vitest';
import { unhandledRejectionsDuring } from '../../../test/unhandled-rejections';

const fetchWithTimeoutMock = vi.fn();
const resolveAndValidateUrlMock = vi.fn();
const resolveStreamMock = vi.fn();
const fetchFromUrlMock = vi.fn();

vi.mock('#lib/server/http/ssrf-protection.js', () => ({
	resolveAndValidateUrl: resolveAndValidateUrlMock,
	fetchWithTimeout: fetchWithTimeoutMock,
	UnsafeUrlError: class UnsafeUrlError extends Error {}
}));

vi.mock('#lib/server/livetv/lineup/ChannelLineupService.js', () => ({
	channelLineupService: { getBackupCount: async () => 0 }
}));

vi.mock('#lib/server/livetv/streaming/LiveTvStreamService.js', () => ({
	getLiveTvStreamService: () => ({
		resolveStream: resolveStreamMock,
		fetchFromUrl: fetchFromUrlMock,
		keepSource: vi.fn()
	})
}));

const { handleStreamGet } = await import('#lib/server/livetv/streaming/StreamRequestHandler.js');
const { getStreamUrlCache } = await import('#lib/server/livetv/streaming/StreamUrlCache.js');
const { GET, HEAD } = await import('./stream/[lineupId]/[...path]/+server');

const playlistOf = (text: string) =>
	new Response(text, { headers: { 'Content-Type': 'application/vnd.apple.mpegurl' } });

/** The entries of a playlist, as the player that got it from `url` fetches them. */
const entries = (playlist: string, url: string | URL) =>
	playlist
		.split('\n')
		.filter((line) => line && !line.startsWith('#'))
		.map((line) => new URL(line, url).href);

async function openPlaylist(lineupId: string): Promise<string[]> {
	const url = new URL(`http://cinephage.test/api/livetv/stream/${lineupId}?format=hls`);
	const response = await handleStreamGet(lineupId, new Request(url), url);
	expect(response.status).toBe(200);
	return entries(await response.text(), url);
}

function event(lineupId: string, href: string, method = 'GET') {
	const url = new URL(href);
	return {
		params: { lineupId, path: url.pathname.split('/').pop() },
		url,
		request: new Request(url, { method })
	} as Parameters<typeof GET>[0] & Parameters<typeof HEAD>[0];
}

/**
 * The playlist and its segments are two routes that only share the URL cache:
 * whatever the first may play, the second has to serve.
 */
describe('segments of a Live TV playlist', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		getStreamUrlCache().clear();
		resolveAndValidateUrlMock.mockImplementation(
			async (url: string, options: { allowPrivateLan?: boolean } = {}) =>
				new URL(url).hostname.startsWith('192.168.') && !options.allowPrivateLan
					? { safe: false, reason: 'Private/internal IP address' }
					: { safe: true }
		);
		fetchWithTimeoutMock.mockImplementation(async () => new Response(new Uint8Array([0x47])));
	});

	function source(url: string, allowPrivateLan = false) {
		resolveStreamMock.mockResolvedValue({
			url,
			type: 'hls',
			accountId: 'account-1',
			channelId: 'channel-1',
			providerType: 'm3u',
			providerHeaders: {},
			allowPrivateLan
		});
	}

	it('are served from the local network when the account allows it', async () => {
		source('http://192.168.0.20:9981/live.m3u8', true);
		fetchFromUrlMock.mockResolvedValue({
			response: playlistOf('#EXTM3U\n#EXTINF:4,\nlive1.ts\n'),
			finalUrl: 'http://192.168.0.20:9981/live.m3u8'
		});

		const [segment] = await openPlaylist('lan');

		expect((await GET(event('lan', segment))).status).toBe(200);
		expect((await HEAD(event('lan', segment, 'HEAD'))).status).toBe(200);
		expect(fetchWithTimeoutMock.mock.calls[0][1]).toMatchObject({ allowPrivateLan: true });
	});

	it('stay off the local network when the account does not allow it', async () => {
		source('https://provider.test/live.m3u8');
		fetchFromUrlMock.mockResolvedValue({
			response: playlistOf('#EXTM3U\n#EXTINF:4,\nhttp://192.168.0.20/live1.ts\n'),
			finalUrl: 'https://provider.test/live.m3u8'
		});

		const [segment] = await openPlaylist('public');

		expect((await GET(event('public', segment))).status).toBe(403);
		expect(fetchWithTimeoutMock).not.toHaveBeenCalled();
	});

	it('are served from the server the playlist was redirected to', async () => {
		source('https://provider.test/live.m3u8');
		fetchFromUrlMock.mockResolvedValue({
			response: playlistOf('#EXTM3U\n#EXTINF:4,\nlive1.ts\n'),
			finalUrl: 'https://edge7.test/abc/live.m3u8'
		});

		const [segment] = await openPlaylist('redirected');

		expect((await GET(event('redirected', segment))).status).toBe(200);
		expect(fetchWithTimeoutMock.mock.calls[0][0]).toBe('https://edge7.test/abc/live1.ts');
	});

	it('serve the key and init segment of another host than the playlist', async () => {
		source('https://provider.test/live.m3u8');
		fetchFromUrlMock.mockResolvedValue({
			response: playlistOf(
				'#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="https://keys.test/k1"\n' +
					'#EXT-X-MAP:URI="https://init.test/init.mp4"\n#EXTINF:4,\nlive1.m4s\n'
			),
			finalUrl: 'https://provider.test/live.m3u8'
		});
		const key = new Uint8Array(16).fill(0x5a);
		const init = new TextEncoder().encode('\0\0\0\x10ftypiso6\0\0\0\0');
		fetchWithTimeoutMock.mockImplementation(
			async (url: string) => new Response(url.startsWith('https://keys.test/') ? key : init)
		);
		const url = new URL('http://cinephage.test/api/livetv/stream/keys?format=hls');
		const playlist = await (await handleStreamGet('keys', new Request(url), url)).text();
		const [keyUrl, initUrl] = Array.from(
			playlist.matchAll(/URI="([^"]+)"/g),
			(match) => new URL(match[1], url).href
		);

		for (const [asked, body] of [
			[keyUrl, key],
			[initUrl, init]
		] as const) {
			const response = await GET(event('keys', asked));
			expect(response.status).toBe(200);
			expect(new Uint8Array(await response.arrayBuffer())).toEqual(body);
		}
	});

	it('follow a redirected variant playlist', async () => {
		source('https://provider.test/master.m3u8');
		fetchFromUrlMock.mockResolvedValue({
			response: playlistOf('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nhd.m3u8\n'),
			finalUrl: 'https://provider.test/master.m3u8'
		});
		const [variant] = await openPlaylist('variant');

		fetchWithTimeoutMock.mockImplementation(async (url: string) => {
			if (url === 'https://provider.test/hd.m3u8') {
				return new Response(null, {
					status: 302,
					headers: { Location: 'https://edge7.test/abc/hd.m3u8' }
				});
			}
			if (url === 'https://edge7.test/abc/hd.m3u8') {
				return playlistOf('#EXTM3U\n#EXTINF:4,\nhd1.ts\n');
			}
			return new Response(new Uint8Array([0x47]));
		});
		const [segment] = entries(await (await GET(event('variant', variant))).text(), variant);

		expect((await GET(event('variant', segment))).status).toBe(200);
		expect(fetchWithTimeoutMock).toHaveBeenLastCalledWith(
			'https://edge7.test/abc/hd1.ts',
			expect.anything(),
			expect.any(Number)
		);
	});

	it('fail without leaving a rejection behind when their source breaks', async () => {
		source('https://provider.test/live.m3u8');
		fetchFromUrlMock.mockResolvedValue({
			response: playlistOf('#EXTM3U\n#EXTINF:4,\nlive1\n'),
			finalUrl: 'https://provider.test/live.m3u8'
		});
		const [segment] = await openPlaylist('broken');
		fetchWithTimeoutMock.mockImplementation(
			async () =>
				new Response(
					new ReadableStream({
						pull(controller) {
							controller.error(new Error('other side closed'));
						}
					})
				)
		);

		const unhandled = await unhandledRejectionsDuring(async () => {
			expect((await GET(event('broken', segment))).status).toBeGreaterThanOrEqual(500);
		});

		expect(unhandled).toEqual([]);
	});
});
