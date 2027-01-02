import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ProviderBusyError } from './provider-busy';
import { ExternalServiceError } from '#lib/errors/index.js';

const getStreamMock = vi.fn();
const invalidateMock = vi.fn();
const allowHostsFromPlaylistMock = vi.fn();
const fetchFromUrlMock = vi.fn();
const keepSourceMock = vi.fn();
const createHlsToTsStreamMock = vi.fn();

vi.mock('../lineup/ChannelLineupService.js', () => ({
	channelLineupService: { getBackupCount: async () => 0 }
}));

vi.mock('./StreamUrlCache.js', () => ({
	getStreamUrlCache: () => ({
		getStream: getStreamMock,
		invalidate: invalidateMock,
		allowHostsFromPlaylist: allowHostsFromPlaylistMock
	})
}));

vi.mock('./LiveTvStreamService.js', () => ({
	getLiveTvStreamService: () => ({ fetchFromUrl: fetchFromUrlMock, keepSource: keepSourceMock })
}));

vi.mock('./HlsToTsConverter.js', () => ({
	createHlsToTsStream: createHlsToTsStreamMock,
	MEDIA_SERVER_START_SECONDS: 40
}));

describe('Live TV stream request handler', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		getStreamMock.mockResolvedValue({
			url: 'https://provider.test/live/channel',
			type: 'unknown',
			channelId: 'channel-1',
			providerType: 'm3u',
			providerHeaders: {}
		});
		createHlsToTsStreamMock.mockReturnValue(new ReadableStream<Uint8Array>());
	});

	function createTrackedBody(chunks: Uint8Array[], close = true) {
		const cancelMock = vi.fn();
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				for (const chunk of chunks) controller.enqueue(chunk);
				if (close) controller.close();
			},
			cancel: cancelMock
		});
		return { body, cancelMock };
	}

	it('validates the configured source during HEAD instead of returning route metadata', async () => {
		fetchFromUrlMock.mockResolvedValue({
			response: new Response(null, {
				status: 200,
				headers: { 'Content-Type': 'video/mp2t' }
			}),
			finalUrl: 'https://provider.test/live/channel'
		});

		const { handleStreamHead } = await import('./StreamRequestHandler');
		const response = await handleStreamHead('lineup-1', new URL('http://cinephage.test/stream'));

		expect(response.status).toBe(200);
		expect(response.headers.get('Content-Type')).toBe('video/mp2t');
		expect(getStreamMock).toHaveBeenCalledWith('lineup-1', 'hls', new Set());
		expect(fetchFromUrlMock).toHaveBeenCalledWith(
			'https://provider.test/live/channel',
			'm3u',
			{},
			expect.any(AbortSignal),
			undefined
		);
	});

	it('closes the upstream body after successful HEAD validation', async () => {
		const { body, cancelMock } = createTrackedBody([new Uint8Array([1, 2, 3])], false);
		fetchFromUrlMock.mockResolvedValue({
			response: new Response(body, {
				status: 200,
				headers: { 'Content-Type': 'video/mp2t' }
			}),
			finalUrl: 'https://provider.test/live/channel'
		});

		const { handleStreamHead } = await import('./StreamRequestHandler');
		const response = await handleStreamHead('lineup-1', new URL('http://cinephage.test/stream'));

		expect(response.status).toBe(200);
		expect(cancelMock).toHaveBeenCalled();
	});

	it('passes the HEAD request signal through to upstream validation', async () => {
		const controller = new AbortController();
		fetchFromUrlMock.mockImplementation(
			(_url: string, _provider: string, _headers: Record<string, string>, signal?: AbortSignal) =>
				new Promise((_resolve, reject) => {
					signal?.addEventListener(
						'abort',
						() => reject(new DOMException('Aborted', 'AbortError')),
						{
							once: true
						}
					);
				})
		);

		const { handleStreamHead } = await import('./StreamRequestHandler');
		const pending = handleStreamHead(
			'lineup-1',
			new URL('http://cinephage.test/stream'),
			controller.signal
		);
		await vi.waitFor(() => expect(fetchFromUrlMock).toHaveBeenCalled());
		controller.abort();
		expect(fetchFromUrlMock.mock.calls[0][3].aborted).toBe(true);
		await expect(pending).resolves.toMatchObject({ status: 502 });
	});

	it('returns an error when no source answers the HEAD request', async () => {
		getStreamMock
			.mockResolvedValueOnce({
				url: 'https://provider.test/live/channel',
				type: 'unknown',
				channelId: 'channel-1',
				providerType: 'm3u'
			})
			.mockRejectedValueOnce(new Error('All 1 sources failed: '));
		fetchFromUrlMock.mockRejectedValueOnce(
			new ExternalServiceError('m3u', 'Upstream error: 404', 404)
		);

		const { handleStreamHead } = await import('./StreamRequestHandler');
		const response = await handleStreamHead('lineup-1', new URL('http://cinephage.test/stream'));

		expect(response.status).toBe(502);
		await expect(response.json()).resolves.toEqual({ error: 'm3u: Upstream error: 404' });
	});

	it('tells the player when a busy provider takes requests again', async () => {
		getStreamMock
			.mockResolvedValueOnce({
				url: 'https://provider.test/live/channel',
				type: 'hls',
				channelId: 'channel-1',
				providerType: 'm3u'
			})
			.mockRejectedValueOnce(new Error('All 1 sources failed: '));
		fetchFromUrlMock.mockRejectedValueOnce(new ProviderBusyError('m3u', 44_200));

		const response = await handleStreamGetForTest(
			new AbortController().signal,
			'http://cinephage.test/stream?format=hls'
		);

		expect(response.status).toBe(429);
		expect(response.headers.get('Retry-After')).toBe('45');
	});

	it('starts with raw TS when a portal refuses playlists', async () => {
		getStreamMock
			.mockResolvedValueOnce({
				url: 'https://portal.test/play',
				type: 'hls',
				channelId: 'channel-1',
				providerType: 'stalker'
			})
			.mockResolvedValueOnce({
				url: 'https://portal.test/play',
				type: 'hls',
				channelId: 'channel-1',
				providerType: 'stalker'
			})
			.mockRejectedValueOnce(new Error('All 1 sources failed: '));
		fetchFromUrlMock
			.mockRejectedValueOnce(new ExternalServiceError('stalker', 'Upstream error: 406', 406))
			.mockRejectedValueOnce(new ExternalServiceError('stalker', 'Upstream error: 406', 406));

		const response = await handleStreamGetForTest(
			new AbortController().signal,
			'http://cinephage.test/stream'
		);

		expect(response.status).toBe(200);
		expect(createHlsToTsStreamMock).toHaveBeenCalledWith(
			expect.objectContaining({ lineupItemId: 'lineup-1', rawTs: true })
		);
	});

	it('uses the upstream response to select HLS-to-TS for extensionless HLS sources', async () => {
		fetchFromUrlMock.mockResolvedValue({
			response: new Response('#EXTM3U\n#EXTINF:6,\nsegment.ts\n', {
				status: 200,
				headers: { 'Content-Type': 'application/vnd.apple.mpegurl' }
			}),
			finalUrl: 'https://provider.test/live/channel'
		});

		const { handleStreamGet } = await import('./StreamRequestHandler');
		const response = await handleStreamGet(
			'lineup-1',
			new Request('http://cinephage.test/stream'),
			new URL('http://cinephage.test/stream')
		);

		expect(response.headers.get('Content-Type')).toBe('video/mp2t');
		expect(createHlsToTsStreamMock).toHaveBeenCalledWith(
			expect.objectContaining({ lineupItemId: 'lineup-1', signal: expect.any(AbortSignal) })
		);
	});

	it.each(['application/octet-stream', null])(
		'uses a bounded body prefix for explicit HLS responses with %s content type',
		async (contentType) => {
			const playlist = '#EXTM3U\n#EXTINF:6,Channel\nsegment.ts\n';
			fetchFromUrlMock.mockResolvedValue({
				response: new Response(playlist, {
					status: 200,
					headers: contentType ? { 'Content-Type': contentType } : undefined
				}),
				finalUrl: 'https://provider.test/live/channel/index'
			});

			const { handleStreamGet } = await import('./StreamRequestHandler');
			const response = await handleStreamGet(
				'lineup-1',
				new Request('http://cinephage.test/stream?format=hls'),
				new URL('http://cinephage.test/stream?format=hls')
			);

			expect(response.headers.get('Content-Type')).toBe('application/vnd.apple.mpegurl');
			expect(await response.text()).toContain('#EXTM3U');
		}
	);

	it('ends the playlist when the channel moves to another source', async () => {
		const from = (channelId: string) => ({
			url: `https://provider.test/${channelId}`,
			type: 'hls',
			channelId,
			providerType: 'm3u',
			providerHeaders: {}
		});
		fetchFromUrlMock.mockImplementation(async (url: string) => ({
			response: new Response('#EXTM3U\n#EXTINF:6,\nsegment.ts\n', {
				headers: { 'Content-Type': 'application/vnd.apple.mpegurl' }
			}),
			finalUrl: url
		}));
		const ask = async (token: string) =>
			(
				await handleStreamGetForTest(
					new AbortController().signal,
					`http://cinephage.test/stream?format=hls&token=${token}`
				)
			).status;

		getStreamMock.mockResolvedValue(from('main'));
		expect(await ask('viewer')).toBe(200);
		expect(await ask('viewer')).toBe(200);

		getStreamMock.mockResolvedValue(from('backup'));
		expect(await ask('viewer')).toBe(410);
		// Opened again, the channel plays from there; another viewer was never on the first source.
		expect(await ask('viewer')).toBe(200);
		expect(await ask('someone-else')).toBe(200);
	});

	it('tells players that share an API key apart', async () => {
		const from = (channelId: string) => ({
			url: `https://provider.test/${channelId}`,
			type: 'hls',
			channelId,
			providerType: 'm3u',
			providerHeaders: {}
		});
		fetchFromUrlMock.mockImplementation(async (url: string) => ({
			response: new Response('#EXTM3U\n#EXTINF:6,\nsegment.ts\n'),
			finalUrl: url
		}));
		const { handleStreamGet } = await import('./StreamRequestHandler');
		const url = new URL('http://cinephage.test/stream?format=hls&api_key=shared');
		const ask = async (player: string) =>
			(
				await handleStreamGet(
					'shared-1',
					new Request(url, { headers: { 'User-Agent': player } }),
					url
				)
			).status;

		getStreamMock.mockResolvedValue(from('main'));
		expect(await ask('vlc')).toBe(200);
		getStreamMock.mockResolvedValue(from('backup'));
		expect(await ask('kodi')).toBe(200);
		expect(await ask('vlc')).toBe(410);
	});

	it('fails safely when an explicit HLS playlist exceeds the response limit', async () => {
		const oversizedPlaylist = '#EXTM3U\n' + 'x'.repeat(5 * 1024 * 1024 + 1);
		fetchFromUrlMock.mockResolvedValue({
			response: new Response(oversizedPlaylist, {
				status: 200,
				headers: { 'Content-Type': 'application/vnd.apple.mpegurl' }
			}),
			finalUrl: 'https://provider.test/live/channel/index'
		});

		const { handleStreamGet } = await import('./StreamRequestHandler');
		const response = await handleStreamGet(
			'lineup-1',
			new Request('http://cinephage.test/stream?format=hls'),
			new URL('http://cinephage.test/stream?format=hls')
		);

		expect(response.status).toBe(502);
	});

	it.each([
		['application/octet-stream', 'octet-stream'],
		[null, 'missing content type']
	])('detects an HLS playlist from a bounded body prefix with %s', async (contentType, _label) => {
		const playlist = '#EXTM3U\n#EXTINF:6,\nsegment.ts\n';
		fetchFromUrlMock.mockResolvedValue({
			response: new Response(new TextEncoder().encode(playlist), {
				status: 200,
				headers: contentType ? { 'Content-Type': contentType } : undefined
			}),
			finalUrl: 'https://provider.test/live/channel'
		});

		const { handleStreamGet } = await import('./StreamRequestHandler');
		await handleStreamGet(
			'lineup-1',
			new Request('http://cinephage.test/stream'),
			new URL('http://cinephage.test/stream')
		);

		expect(createHlsToTsStreamMock).toHaveBeenCalledWith(
			expect.objectContaining({
				lineupItemId: 'lineup-1',
				signal: expect.any(AbortSignal),
				initialPlaylist: expect.objectContaining({ text: playlist })
			})
		);
	});

	it('fetches the default HLS playlist once and hands it to the converter', async () => {
		const playlist = '#EXTM3U\n#EXTINF:6,Channel\nsegment.ts\n';
		fetchFromUrlMock.mockResolvedValue({
			response: new Response(new TextEncoder().encode(playlist), {
				status: 200,
				headers: { 'Content-Type': 'application/octet-stream' }
			}),
			finalUrl: 'https://provider.test/live/channel/index'
		});

		const { handleStreamGet } = await import('./StreamRequestHandler');
		await handleStreamGet(
			'lineup-1',
			new Request('http://cinephage.test/stream'),
			new URL('http://cinephage.test/stream')
		);

		expect(fetchFromUrlMock).toHaveBeenCalledTimes(1);
		expect(createHlsToTsStreamMock.mock.calls[0][0].initialPlaylist).toEqual(
			expect.objectContaining({
				text: playlist,
				finalUrl: 'https://provider.test/live/channel/index',
				providerHeaders: {}
			})
		);
	});

	it('preserves a direct MPEG-TS response body without probing it', async () => {
		const segment = new Uint8Array([0x47, 0x00, 0x01, 0x02]);
		const { body, cancelMock } = createTrackedBody([segment]);
		fetchFromUrlMock.mockResolvedValue({
			response: new Response(body, {
				status: 200,
				headers: { 'Content-Type': 'video/mp2t' }
			}),
			finalUrl: 'https://provider.test/live/channel'
		});

		const { handleStreamGet } = await import('./StreamRequestHandler');
		const response = await handleStreamGet(
			'lineup-1',
			new Request('http://cinephage.test/stream'),
			new URL('http://cinephage.test/stream')
		);

		expect(createHlsToTsStreamMock).not.toHaveBeenCalled();
		expect(new Uint8Array(await response.arrayBuffer())).toEqual(segment);
		expect(cancelMock).not.toHaveBeenCalled();
	});

	it('preserves streaming behavior for explicit TS format', async () => {
		const segment = new Uint8Array([0x47, 0x10, 0x11, 0x12]);
		const { body, cancelMock } = createTrackedBody([segment]);
		fetchFromUrlMock.mockResolvedValue({
			response: new Response(body, {
				status: 200,
				headers: { 'Content-Type': 'video/mp2t' }
			}),
			finalUrl: 'https://provider.test/live/channel'
		});

		const { handleStreamGet } = await import('./StreamRequestHandler');
		const response = await handleStreamGet(
			'lineup-1',
			new Request('http://cinephage.test/stream?format=ts'),
			new URL('http://cinephage.test/stream?format=ts')
		);

		expect(getStreamMock).toHaveBeenCalledWith('lineup-1', 'ts', new Set());
		expect(response.headers.get('Content-Type')).toBe('video/mp2t');
		expect(new Uint8Array(await response.arrayBuffer())).toEqual(segment);
		expect(cancelMock).not.toHaveBeenCalled();
	});

	it('propagates the request signal to every initial Live TV fetch mode', async () => {
		for (const format of ['hls', 'ts', undefined]) {
			vi.clearAllMocks();
			getStreamMock.mockResolvedValue({
				url: 'https://provider.test/live/channel',
				type: 'unknown',
				channelId: 'channel-1',
				providerType: 'm3u',
				providerHeaders: {}
			});
			fetchFromUrlMock.mockResolvedValue({
				response: new Response(new Uint8Array([0x47]), {
					status: 200,
					headers: { 'Content-Type': 'video/mp2t' }
				}),
				finalUrl: 'https://provider.test/live/channel'
			});
			const controller = new AbortController();
			const requestUrl = `http://cinephage.test/stream${format ? `?format=${format}` : ''}`;
			await handleStreamGetForTest(controller.signal, requestUrl);

			expect(fetchFromUrlMock).toHaveBeenCalledWith(
				'https://provider.test/live/channel',
				'm3u',
				{},
				expect.anything(),
				undefined
			);
		}
	});

	it('aborts an active initial Live TV fetch when the request disconnects', async () => {
		const controller = new AbortController();
		fetchFromUrlMock.mockImplementation(
			(_url: string, _provider: string, _headers: Record<string, string>, signal?: AbortSignal) =>
				new Promise((_resolve, reject) => {
					signal?.addEventListener(
						'abort',
						() => reject(new DOMException('Aborted', 'AbortError')),
						{
							once: true
						}
					);
				})
		);

		const pending = handleStreamGetForTest(controller.signal, 'http://cinephage.test/stream');
		await vi.waitFor(() => expect(fetchFromUrlMock).toHaveBeenCalled());
		controller.abort();

		const response = await pending;
		// The viewer left: that is no failure of the channel.
		expect(response.status).toBe(499);
	});
	it('applies the playlist unwrap hint to segment proxy URLs', async () => {
		const playlist =
			'#EXTM3U\n#EXT-X-CINEPHAGE-UNWRAP:zlive-referer-1\n#EXTINF:6,Channel\nsegment.ts\n';
		fetchFromUrlMock.mockResolvedValue({
			response: new Response(playlist, {
				status: 200,
				headers: { 'Content-Type': 'application/vnd.apple.mpegurl' }
			}),
			finalUrl: 'https://provider.test/live/channel/index.m3u8'
		});

		const { handleStreamGet } = await import('./StreamRequestHandler');
		const response = await handleStreamGet(
			'lineup-1',
			new Request('http://cinephage.test/stream?format=hls'),
			new URL('http://cinephage.test/stream?format=hls')
		);

		const body = await response.text();
		const segmentUrl = body
			.split('\n')
			.map((line) => line.trim())
			.find((line) => line.includes('segment.ts'));
		expect(segmentUrl).toBeTruthy();

		const encodedHeaders = new URL(segmentUrl!, 'http://cinephage.test').searchParams.get('h');
		expect(encodedHeaders).toBeTruthy();
		expect(JSON.parse(atob(encodedHeaders!))).toEqual({ Referer: 'https://zlive.st/' });
	});

	it('keeps the play token on rewritten HLS URLs and learns the playlist hosts', async () => {
		const playlist = [
			'#EXTM3U',
			'#EXT-X-STREAM-INF:BANDWIDTH=1000000',
			'https://cdn.test/variant.m3u8'
		].join('\n');
		fetchFromUrlMock.mockResolvedValue({
			response: new Response(playlist, {
				status: 200,
				headers: { 'Content-Type': 'application/vnd.apple.mpegurl' }
			}),
			finalUrl: 'https://provider.test/live/master.m3u8'
		});

		const { handleStreamGet } = await import('./StreamRequestHandler');
		const url = new URL(
			'http://cinephage.test/api/livetv/stream/lineup-1?format=hls&token=signed-token'
		);
		const response = await handleStreamGet('lineup-1', new Request(url), url);

		expect(response.status).toBe(200);
		expect(allowHostsFromPlaylistMock).toHaveBeenCalledWith(
			'lineup-1',
			playlist,
			'https://provider.test/live/master.m3u8'
		);
		const variantUrl = (await response.text())
			.split('\n')
			.map((line) => line.trim())
			.find((line) => line && !line.startsWith('#'));
		// Relative: the player goes on where it got the playlist.
		expect(variantUrl).toMatch(/^lineup-1\/segment\.m3u8\?url=/);
		expect(variantUrl).toContain('&token=signed-token');

		fetchFromUrlMock.mockResolvedValue({
			response: new Response(playlist),
			finalUrl: 'https://provider.test/live/master.m3u8'
		});
		const inFolder = new URL(
			'http://cinephage.test/api/livetv/stream/lineup-1/index.m3u8?format=hls'
		);
		const again = await handleStreamGet('lineup-1', new Request(inFolder), inFolder);
		expect(await again.text()).toMatch(/^segment\.m3u8\?url=/m);
	});
});

async function handleStreamGetForTest(signal: AbortSignal, requestUrl: string): Promise<Response> {
	const { handleStreamGet } = await import('./StreamRequestHandler');
	return handleStreamGet('lineup-1', new Request(requestUrl, { signal }), new URL(requestUrl));
}
