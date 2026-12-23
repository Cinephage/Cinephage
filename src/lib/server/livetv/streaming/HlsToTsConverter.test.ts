import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ExternalServiceError } from '#lib/errors/index.js';
import { ProviderBusyError } from './provider-busy';

const getStreamMock = vi.fn();
const invalidateMock = vi.fn();
const fetchFromUrlMock = vi.fn();
const resolveAndValidateUrlMock = vi.fn();
const loggingMocks = vi.hoisted(() => ({
	debug: vi.fn(),
	info: vi.fn(),
	warn: vi.fn(),
	error: vi.fn()
}));

vi.mock('#lib/logging/index.js', () => ({
	createChildLogger: () => loggingMocks
}));

vi.mock('../lineup/ChannelLineupService.js', () => ({
	channelLineupService: { getBackupCount: async () => 0 }
}));

vi.mock('./StreamUrlCache.js', () => ({
	getStreamUrlCache: () => ({ getStream: getStreamMock, invalidate: invalidateMock })
}));

vi.mock('./LiveTvStreamService.js', () => ({
	getLiveTvStreamService: () => ({ fetchFromUrl: fetchFromUrlMock, keepSource: vi.fn() })
}));

vi.mock('#lib/server/http/ssrf-protection.js', () => ({
	resolveAndValidateUrl: resolveAndValidateUrlMock
}));

describe('HlsToTsConverter URL safety', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		getStreamMock.mockResolvedValue({
			url: 'https://provider.test/live/master',
			type: 'hls',
			channelId: 'channel-1',
			providerType: 'm3u',
			providerHeaders: {}
		});
		resolveAndValidateUrlMock.mockResolvedValue({ safe: true });
	});

	/** Two well-formed TS packets (sync byte + filler), the smallest body the
	 * segment sniff chain accepts as a valid MPEG-TS segment. */
	function tsSegment(fill = 0x10): Uint8Array<ArrayBuffer> {
		const out = new Uint8Array(376);
		for (let packet = 0; packet < 2; packet++) {
			out[packet * 188] = 0x47;
			out.fill(fill, packet * 188 + 1, (packet + 1) * 188);
		}
		return out;
	}

	it('uses the playlist it is given without fetching it again', async () => {
		const controller = new AbortController();
		const playlistText = '#EXTM3U\n#EXTINF:6,Channel\nhttps://cdn.test/segment.ts\n';
		const segment = tsSegment();
		const fetchMock = vi.fn().mockResolvedValue(new Response(segment, { status: 200 }));
		vi.stubGlobal('fetch', fetchMock);

		const { createHlsToTsStream } = await import('./HlsToTsConverter');
		const stream = createHlsToTsStream({
			lineupItemId: 'lineup-1',
			signal: controller.signal,
			initialPlaylist: {
				text: playlistText,
				url: 'https://provider.test/live/channel',
				finalUrl: 'https://provider.test/live/channel/index',
				channelId: 'channel-1',
				providerType: 'm3u',
				providerHeaders: {}
			}
		});

		const reader = stream.getReader();
		await expect(reader.read()).resolves.toEqual({
			done: false,
			value: segment
		});
		controller.abort();

		expect(fetchFromUrlMock).not.toHaveBeenCalled();
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it('unwraps a camouflaged segment before delivering it as TS', async () => {
		const controller = new AbortController();
		const playlistText = '#EXTM3U\n#EXTINF:6,Channel\nhttps://cdn.test/segment.ts\n';
		const segment = tsSegment(0x20);
		const wrapped = new Uint8Array(8 + segment.byteLength);
		wrapped.set(new TextEncoder().encode('TIKTIRAW'), 0);
		wrapped.set(segment, 8);
		const fetchMock = vi.fn().mockResolvedValue(new Response(wrapped, { status: 200 }));
		vi.stubGlobal('fetch', fetchMock);

		const { createHlsToTsStream } = await import('./HlsToTsConverter');
		const stream = createHlsToTsStream({
			lineupItemId: 'lineup-1',
			signal: controller.signal,
			initialPlaylist: {
				text: playlistText,
				url: 'https://provider.test/live/channel',
				finalUrl: 'https://provider.test/live/channel/index',
				channelId: 'channel-1',
				providerType: 'm3u',
				providerHeaders: {}
			}
		});

		const reader = stream.getReader();
		await expect(reader.read()).resolves.toEqual({
			done: false,
			value: segment
		});
		controller.abort();
	});

	it('skips a segment whose container matches no known camo format', async () => {
		const controller = new AbortController();
		const playlistText = '#EXTM3U\n#EXTINF:6,Channel\nhttps://cdn.test/segment.ts\n';
		const padded = new Uint8Array(512);
		padded.set(new TextEncoder().encode('<html>upstream error page</html>'), 0);
		const fetchMock = vi.fn().mockResolvedValue(new Response(padded, { status: 200 }));
		vi.stubGlobal('fetch', fetchMock);
		loggingMocks.warn.mockClear();

		const { createHlsToTsStream } = await import('./HlsToTsConverter');
		const stream = createHlsToTsStream({
			lineupItemId: 'lineup-1',
			signal: controller.signal,
			initialPlaylist: {
				text: playlistText,
				url: 'https://provider.test/live/channel',
				finalUrl: 'https://provider.test/live/channel/index',
				channelId: 'channel-1',
				providerType: 'm3u',
				providerHeaders: {}
			}
		});

		const reader = stream.getReader();
		// The unreadable segment is skipped (not delivered, stream not killed).
		const firstRead = await Promise.race([
			reader.read(),
			new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), 3000))
		]);
		expect(firstRead).toBe('timeout');
		expect(loggingMocks.warn).toHaveBeenCalledWith(
			expect.objectContaining({ lineupItemId: 'lineup-1', sequence: 0 }),
			'[HlsToTsConverter] Unrecognized camouflaged segment format'
		);
		controller.abort();
	});

	it('rejects a private HLS variant URL before fetching it', async () => {
		const controller = new AbortController();
		const privateVariant = 'http://127.0.0.1:8080/private.m3u8';
		resolveAndValidateUrlMock.mockImplementation(async (url: string) => {
			if (url === privateVariant) {
				controller.abort();
				return { safe: false, reason: 'private address' };
			}
			return { safe: true };
		});
		fetchFromUrlMock.mockResolvedValue({
			response: new Response(`#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000\n${privateVariant}\n`, {
				status: 200
			}),
			finalUrl: 'https://provider.test/live/master'
		});

		const { createHlsToTsStream } = await import('./HlsToTsConverter');
		const stream = createHlsToTsStream({
			lineupItemId: 'lineup-1',
			maxConsecutiveErrors: 1,
			signal: controller.signal
		});
		await stream.getReader().read();

		expect(resolveAndValidateUrlMock).toHaveBeenCalledWith(privateVariant, {
			allowPrivateLan: false
		});
		expect(fetchFromUrlMock).toHaveBeenCalledTimes(1);
	});

	it('validates every variant redirect hop before following it', async () => {
		const controller = new AbortController();
		const privateRedirect = 'http://127.0.0.1:8080/private.m3u8';
		resolveAndValidateUrlMock.mockImplementation(async (url: string) => {
			if (url === privateRedirect) {
				controller.abort();
				return { safe: false, reason: 'private address' };
			}
			return { safe: true };
		});
		const fetchMock = vi
			.fn()
			.mockResolvedValue(
				new Response(null, { status: 302, headers: { Location: privateRedirect } })
			);
		vi.stubGlobal('fetch', fetchMock);
		fetchFromUrlMock.mockResolvedValue({
			response: new Response(
				'#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000\nhttps://cdn.test/media.m3u8\n',
				{
					status: 200
				}
			),
			finalUrl: 'https://provider.test/live/master'
		});

		const { createHlsToTsStream } = await import('./HlsToTsConverter');
		await createHlsToTsStream({ lineupItemId: 'lineup-1', signal: controller.signal })
			.getReader()
			.read();

		expect(resolveAndValidateUrlMock).toHaveBeenCalledWith(privateRedirect, {
			allowPrivateLan: false
		});
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it('validates segment URLs and propagates the request signal to network fetches', async () => {
		const controller = new AbortController();
		const privateSegment = 'http://127.0.0.1:8080/private.ts';
		resolveAndValidateUrlMock.mockImplementation(async (url: string) => {
			if (url === privateSegment) {
				controller.abort();
				return { safe: false, reason: 'private address' };
			}
			return { safe: true };
		});
		fetchFromUrlMock.mockResolvedValue({
			response: new Response(`#EXTM3U\n#EXTINF:6,Channel\n${privateSegment}\n`, {
				status: 200
			}),
			finalUrl: 'https://provider.test/live/media.m3u8'
		});

		const fetchMock = vi.fn();
		vi.stubGlobal('fetch', fetchMock);
		const { createHlsToTsStream } = await import('./HlsToTsConverter');
		const stream = createHlsToTsStream({ lineupItemId: 'lineup-1', signal: controller.signal });
		await stream.getReader().read();

		expect(resolveAndValidateUrlMock).toHaveBeenCalledWith(privateSegment, {
			allowPrivateLan: false
		});
		expect(fetchMock).not.toHaveBeenCalled();
		expect(fetchFromUrlMock).toHaveBeenCalledWith(
			'https://provider.test/live/master',
			'm3u',
			{},
			expect.any(AbortSignal),
			undefined
		);
	});

	it('does not start network work for an already-aborted signal', async () => {
		const controller = new AbortController();
		controller.abort();
		const { createHlsToTsStream } = await import('./HlsToTsConverter');

		createHlsToTsStream({ lineupItemId: 'lineup-1', signal: controller.signal });
		await Promise.resolve();

		expect(getStreamMock).not.toHaveBeenCalled();
		expect(fetchFromUrlMock).not.toHaveBeenCalled();
	});

	it('aborts an active playlist fetch when the signal is cancelled', async () => {
		const controller = new AbortController();
		fetchFromUrlMock.mockImplementation(
			(
				_url: string,
				_providerType: string,
				_headers: Record<string, string>,
				signal?: AbortSignal
			) =>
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

		const { createHlsToTsStream } = await import('./HlsToTsConverter');
		const stream = createHlsToTsStream({ lineupItemId: 'lineup-1', signal: controller.signal });
		await vi.waitFor(() => expect(fetchFromUrlMock).toHaveBeenCalled());
		controller.abort();

		await expect(stream.getReader().read()).resolves.toEqual({ done: true, value: undefined });
	});

	it('cancels the upstream segment body when the declared size is too large', async () => {
		const cancelMock = vi.fn();
		vi.stubGlobal(
			'fetch',
			vi.fn().mockResolvedValue(
				new Response(new ReadableStream<Uint8Array>({ cancel: cancelMock }), {
					status: 200,
					headers: { 'Content-Length': String(50 * 1024 * 1024 + 1) }
				})
			)
		);

		const { fetchSegment } = await import('./HlsToTsConverter');
		await expect(fetchSegment('https://cdn.test/segment.ts', {}, 1000)).rejects.toThrow();
		expect(cancelMock).toHaveBeenCalled();
	});

	it('cancels the upstream segment body when a chunked download exceeds the limit', async () => {
		const cancelMock = vi.fn();
		vi.stubGlobal(
			'fetch',
			vi.fn().mockResolvedValue(
				new Response(
					new ReadableStream<Uint8Array>({
						pull(controller) {
							controller.enqueue(new Uint8Array(25 * 1024 * 1024));
						},
						cancel: cancelMock
					}),
					{ status: 200 }
				)
			)
		);

		const { fetchSegment } = await import('./HlsToTsConverter');
		await expect(fetchSegment('https://cdn.test/segment.ts', {}, 1000)).rejects.toThrow();
		expect(cancelMock).toHaveBeenCalled();
	});

	it('aborts an active upstream fetch when the consumer cancels the converter', async () => {
		let upstreamAbort: AbortSignal | undefined;
		fetchFromUrlMock.mockImplementation(
			(_url: string, _provider: string, _headers: Record<string, string>, signal?: AbortSignal) => {
				upstreamAbort = signal;
				return new Promise((_resolve, reject) => {
					signal?.addEventListener(
						'abort',
						() => reject(new DOMException('Aborted', 'AbortError')),
						{
							once: true
						}
					);
				});
			}
		);

		const { createHlsToTsStream } = await import('./HlsToTsConverter');
		const reader = createHlsToTsStream({ lineupItemId: 'lineup-1' }).getReader();
		await vi.waitFor(() => expect(fetchFromUrlMock).toHaveBeenCalled());
		await reader.cancel();

		expect(upstreamAbort?.aborted).toBe(true);
	});

	it('does not wait through playlist backoff after the request is aborted', async () => {
		vi.useFakeTimers();
		try {
			getStreamMock.mockRejectedValue(new Error('temporary failure'));
			const controller = new AbortController();
			const { createHlsToTsStream } = await import('./HlsToTsConverter');
			const reader = createHlsToTsStream({
				lineupItemId: 'lineup-1',
				signal: controller.signal
			}).getReader();
			const read = reader.read();
			await vi.waitFor(() => expect(getStreamMock).toHaveBeenCalled());
			controller.abort();
			await read;
			await vi.advanceTimersByTimeAsync(0);
			expect(vi.getTimerCount()).toBe(0);
		} finally {
			vi.useRealTimers();
		}
	});

	it('does not start a segment fetch if the signal aborts during URL validation', async () => {
		const controller = new AbortController();
		let releaseValidation!: (result: { safe: boolean }) => void;
		resolveAndValidateUrlMock.mockReturnValue(
			new Promise<{ safe: boolean }>((resolve) => {
				releaseValidation = resolve;
			})
		);
		const fetchMock = vi.fn();
		vi.stubGlobal('fetch', fetchMock);
		const { fetchSegment } = await import('./HlsToTsConverter');
		const segmentPromise = fetchSegment('https://cdn.test/segment.ts', {}, 1000, controller.signal);
		await vi.waitFor(() => expect(resolveAndValidateUrlMock).toHaveBeenCalled());
		controller.abort();
		releaseValidation({ safe: true });

		await expect(segmentPromise).rejects.toThrow();
		expect(fetchMock).not.toHaveBeenCalled();
	});
	it('fetches segments with the playlist unwrap headers', async () => {
		const controller = new AbortController();
		const playlistText =
			'#EXTM3U\n#EXT-X-CINEPHAGE-UNWRAP:zlive-referer-1\n#EXTINF:6,Channel\nhttps://cdn.test/segment.ts\n';
		const fetchMock = vi.fn().mockResolvedValue(new Response(tsSegment(), { status: 200 }));
		vi.stubGlobal('fetch', fetchMock);

		const { createHlsToTsStream } = await import('./HlsToTsConverter');
		const stream = createHlsToTsStream({
			lineupItemId: 'lineup-1',
			signal: controller.signal,
			initialPlaylist: {
				text: playlistText,
				url: 'https://provider.test/live/channel',
				finalUrl: 'https://provider.test/live/channel/index',
				channelId: 'channel-1',
				providerType: 'm3u',
				providerHeaders: {}
			}
		});

		const reader = stream.getReader();
		await reader.read();
		controller.abort();

		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(fetchMock.mock.calls[0][1].headers).toMatchObject({
			Referer: 'https://zlive.st/'
		});
	});

	describe('over several playlists', () => {
		beforeEach(() => {
			vi.useFakeTimers();
		});

		afterEach(() => {
			vi.useRealTimers();
		});

		const playlist = (first: number, names: string[]) =>
			`#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXT-X-MEDIA-SEQUENCE:${first}\n` +
			names.map((name) => `#EXTINF:4,\nhttps://cdn.test/${name}.ts\n`).join('');

		const source = (channelId: string, url = `https://provider.test/${channelId}`) => ({
			url,
			type: 'hls',
			channelId,
			providerType: 'm3u',
			providerHeaders: {}
		});

		/**
		 * Converts for a while and tells which segments were fetched.
		 *
		 * @param playlists - What the addresses that are not segments answer
		 */
		async function segmentsWithin(
			ms: number,
			playlists: Record<string, () => Response> = {}
		): Promise<string[]> {
			const segments: string[] = [];
			vi.stubGlobal(
				'fetch',
				vi.fn(async (url: string) => {
					if (playlists[url]) return playlists[url]();
					segments.push(url.replace('https://cdn.test/', ''));
					return new Response(tsSegment(), { status: 200 });
				})
			);
			const { createHlsToTsStream } = await import('./HlsToTsConverter');
			const controller = new AbortController();
			createHlsToTsStream({ lineupItemId: 'lineup-1', signal: controller.signal });
			await vi.advanceTimersByTimeAsync(ms);
			controller.abort();
			await vi.advanceTimersByTimeAsync(0);
			return segments;
		}

		it('asks for the media playlist again, not for a new address', async () => {
			getStreamMock.mockResolvedValue(source('main'));
			fetchFromUrlMock.mockResolvedValue({
				response: new Response(
					'#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000\nhttps://edge.test/video.m3u8\n'
				),
				finalUrl: 'https://provider.test/main'
			});
			let next = 10;

			const segments = await segmentsWithin(7_000, {
				'https://edge.test/video.m3u8': () => new Response(playlist(next, [`s${next++}`]))
			});

			expect(segments).toEqual(['s10.ts', 's11.ts', 's12.ts', 's13.ts']);
			expect(getStreamMock).toHaveBeenCalledTimes(1);
			expect(fetchFromUrlMock).toHaveBeenCalledTimes(1);
		});

		it('asks a portal for a new address each time, as its tokens work once', async () => {
			getStreamMock.mockResolvedValue({ ...source('main'), providerType: 'stalker' });
			let next = 10;
			fetchFromUrlMock.mockImplementation(async (url: string) => ({
				response: new Response(playlist(next, [`s${next++}`])),
				finalUrl: url
			}));

			await expect(segmentsWithin(5_000)).resolves.toEqual(['s10.ts', 's11.ts', 's12.ts']);
			expect(getStreamMock).toHaveBeenCalledTimes(3);
		});

		it('finds the segments of a playlist that was moved', async () => {
			getStreamMock.mockResolvedValue(source('main'));
			fetchFromUrlMock.mockResolvedValue({
				response: new Response(
					'#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000\nhttps://edge.test/video.m3u8\n'
				),
				finalUrl: 'https://provider.test/main'
			});

			await expect(
				segmentsWithin(1_000, {
					'https://edge.test/video.m3u8': () =>
						new Response(null, {
							status: 302,
							headers: { Location: 'https://node7.test/live/video.m3u8' }
						}),
					'https://node7.test/live/video.m3u8': () =>
						new Response('#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\nseg-1.ts\n')
				})
			).resolves.toEqual(['https://node7.test/live/seg-1.ts']);
		});

		it('opens the stream again when its playlist is gone', async () => {
			getStreamMock.mockResolvedValue(source('main'));
			let opened = 0;
			fetchFromUrlMock.mockImplementation(async (url: string) => {
				opened++;
				return {
					response: new Response(playlist(opened * 10, [`s${opened * 10}`])),
					finalUrl: url
				};
			});

			await expect(
				segmentsWithin(3_000, {
					'https://provider.test/main': () => new Response(null, { status: 403 })
				})
			).resolves.toEqual(['s10.ts', 's20.ts']);
			expect(loggingMocks.warn).not.toHaveBeenCalled();
		});

		it('goes on when the encoder starts counting anew', async () => {
			getStreamMock.mockResolvedValue(source('main'));
			fetchFromUrlMock.mockResolvedValue({
				response: new Response(playlist(900, ['m900', 'm901'])),
				finalUrl: 'https://provider.test/main'
			});

			const segments = await segmentsWithin(9_000, {
				'https://provider.test/main': () => new Response(playlist(3, ['r3', 'r4']))
			});

			expect(segments).toEqual(['m900.ts', 'm901.ts', 'r3.ts', 'r4.ts']);
		});

		it('does not repeat segments when a server lags behind another', async () => {
			getStreamMock.mockResolvedValue(source('main'));
			fetchFromUrlMock.mockResolvedValue({
				response: new Response(playlist(10, ['s10', 's11', 's12'])),
				finalUrl: 'https://provider.test/main'
			});

			await expect(
				segmentsWithin(9_000, {
					'https://provider.test/main': () => new Response(playlist(8, ['s8', 's9', 's10']))
				})
			).resolves.toEqual(['s10.ts', 's11.ts', 's12.ts']);
		});

		it('takes another source when the playlist gets stuck', async () => {
			getStreamMock.mockImplementation(
				async (_id: string, _format: string, failed: ReadonlySet<string>) =>
					source(failed.has('main') ? 'backup' : 'main')
			);
			fetchFromUrlMock.mockImplementation(async (url: string) => ({
				response: new Response(
					url.endsWith('/main') ? playlist(10, ['m10']) : playlist(10, ['b10'])
				),
				finalUrl: url
			}));

			const segments = await segmentsWithin(17_000, {
				'https://provider.test/main': () => new Response(playlist(10, ['m10'])),
				'https://provider.test/backup': () => new Response(playlist(11, ['b11']))
			});

			expect(segments).toEqual(['m10.ts', 'b10.ts', 'b11.ts']);
		});

		it('stops fetching for a paused player and goes on once it reads again', async () => {
			getStreamMock.mockResolvedValue(source('main'));
			let next = 10;
			const answer = () => new Response(playlist(next, [`s${next++}`]));
			fetchFromUrlMock.mockImplementation(async (url: string) => ({
				response: answer(),
				finalUrl: url
			}));
			const segment = new Uint8Array(188 * 60_000); // 11 MB
			for (let at = 0; at < segment.length; at += 188) segment[at] = 0x47;
			let segments = 0;
			vi.stubGlobal(
				'fetch',
				vi.fn(async (url: string) => {
					if (url === 'https://provider.test/main') return answer();
					segments++;
					return new Response(segment);
				})
			);

			const { createHlsToTsStream } = await import('./HlsToTsConverter');
			const controller = new AbortController();
			const reader = createHlsToTsStream({
				lineupItemId: 'lineup-1',
				signal: controller.signal
			}).getReader();
			await vi.advanceTimersByTimeAsync(10 * 60_000);
			expect(segments).toBe(3);

			await reader.read();
			await vi.advanceTimersByTimeAsync(3_000);
			expect(segments).toBe(4);
			expect(getStreamMock).toHaveBeenCalledTimes(1);
			controller.abort();
		});

		it('keeps no more than that of one playlist either', async () => {
			getStreamMock.mockResolvedValue(source('main'));
			const long = playlist(10, ['s10', 's11', 's12', 's13', 's14', 's15']).replaceAll(
				'#EXTINF:4,',
				'#EXTINF:1,'
			);
			fetchFromUrlMock.mockImplementation(async (url: string) => ({
				response: new Response(long),
				finalUrl: url
			}));
			const segment = new Uint8Array(188 * 60_000); // 11 MB
			for (let at = 0; at < segment.length; at += 188) segment[at] = 0x47;
			const fetchMock = vi.fn(async (_url: string) => new Response(segment));
			vi.stubGlobal('fetch', fetchMock);

			const { createHlsToTsStream } = await import('./HlsToTsConverter');
			const controller = new AbortController();
			createHlsToTsStream({ lineupItemId: 'lineup-1', signal: controller.signal });
			await vi.advanceTimersByTimeAsync(60_000);
			expect(fetchMock).toHaveBeenCalledTimes(3);
			controller.abort();
		});

		it('goes on with a backup that numbers its segments from the start', async () => {
			getStreamMock.mockResolvedValueOnce(source('main')).mockResolvedValue(source('backup'));
			fetchFromUrlMock.mockImplementation(async (url: string) => ({
				response: new Response(
					url.endsWith('/main') ? playlist(900, ['m900', 'm901']) : playlist(3, ['b3', 'b4'])
				),
				finalUrl: url
			}));

			await expect(
				segmentsWithin(3_000, {
					'https://provider.test/main': () => new Response(null, { status: 502 })
				})
			).resolves.toEqual(['m900.ts', 'm901.ts', 'b3.ts', 'b4.ts']);
		});

		it('goes on with a backup that sends one TS stream', async () => {
			getStreamMock.mockResolvedValueOnce(source('main')).mockResolvedValue(source('backup'));
			const chunk = tsSegment(0x30);
			fetchFromUrlMock.mockImplementation(async (url: string) => ({
				response: url.endsWith('/main')
					? new Response(playlist(10, ['m10']))
					: new Response(chunk, { headers: { 'Content-Type': 'application/octet-stream' } }),
				finalUrl: url
			}));
			vi.stubGlobal(
				'fetch',
				vi.fn(async (url: string) =>
					url.startsWith('https://cdn.test/')
						? new Response(tsSegment())
						: new Response(null, { status: 502 })
				)
			);

			const { createHlsToTsStream } = await import('./HlsToTsConverter');
			const controller = new AbortController();
			const reader = createHlsToTsStream({
				lineupItemId: 'lineup-1',
				signal: controller.signal
			}).getReader();
			await vi.advanceTimersByTimeAsync(3_000);

			await expect(reader.read()).resolves.toEqual({ done: false, value: tsSegment() });
			await expect(reader.read()).resolves.toEqual({ done: false, value: chunk });
			controller.abort();
			expect(loggingMocks.warn).not.toHaveBeenCalled();
		});

		it('goes on with a playlist when the backup of a raw TS portal sends one', async () => {
			getStreamMock.mockResolvedValue(source('backup'));
			fetchFromUrlMock.mockImplementation(async (url: string) => ({
				response: new Response(playlist(10, ['b10'])),
				finalUrl: url
			}));
			vi.stubGlobal(
				'fetch',
				vi.fn(async () => new Response(tsSegment()))
			);

			const { createHlsToTsStream } = await import('./HlsToTsConverter');
			const controller = new AbortController();
			const reader = createHlsToTsStream({
				lineupItemId: 'lineup-1',
				rawTs: true,
				signal: controller.signal
			}).getReader();
			await expect(reader.read()).resolves.toEqual({ done: false, value: tsSegment() });
			controller.abort();
			expect(fetchFromUrlMock).toHaveBeenCalledTimes(1);
		});

		it('leaves some time between two requests for a stream that ends at once', async () => {
			getStreamMock.mockResolvedValue(source('main'));
			fetchFromUrlMock.mockImplementation(async (url: string) => ({
				response: new Response(tsSegment(), { headers: { 'Content-Type': 'video/mp2t' } }),
				finalUrl: url
			}));

			await segmentsWithin(9_000);
			expect(fetchFromUrlMock).toHaveBeenCalledTimes(5);
		});

		it.each([
			['a page', '<html>Channel not found</html>'],
			['a playlist without a segment', '#EXTM3U\n#EXT-X-TARGETDURATION:4\n'],
			['a list of variants that are gone', '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\ngone.m3u8\n']
		])('takes another source when one answers with %s', async (_what, answer) => {
			getStreamMock.mockImplementation(
				async (_id: string, _format: string, failed: ReadonlySet<string>) =>
					source(failed.has('main') ? 'backup' : 'main')
			);
			fetchFromUrlMock.mockImplementation(async (url: string) => ({
				response: new Response(url.endsWith('/main') ? answer : playlist(10, ['b10'])),
				finalUrl: url
			}));

			await expect(
				segmentsWithin(7_500, {
					'https://provider.test/gone.m3u8': () => new Response(null, { status: 404 }),
					'https://provider.test/backup': () => new Response(playlist(10, ['b10']))
				})
			).resolves.toEqual(['b10.ts']);
		});

		it('starts near the end of a playlist that lists hours', async () => {
			getStreamMock.mockResolvedValue(source('main'));
			const names = Array.from({ length: 900 }, (_, index) => `s${index}`);
			fetchFromUrlMock.mockResolvedValue({
				response: new Response(playlist(0, names)),
				finalUrl: 'https://provider.test/main'
			});

			await expect(segmentsWithin(1_000)).resolves.toEqual(
				names.slice(-5).map((name) => `${name}.ts`)
			);
		});

		it('comes back when a busy provider said to, however long that is', async () => {
			getStreamMock.mockResolvedValue(source('main'));
			const busyUntil = Date.now() + 45_000;
			fetchFromUrlMock.mockImplementation(async (url: string) => {
				if (Date.now() < busyUntil) {
					throw new ProviderBusyError('m3u', busyUntil - Date.now());
				}
				return { response: new Response(playlist(10, ['s10'])), finalUrl: url };
			});

			await expect(
				segmentsWithin(47_000, {
					'https://provider.test/main': () => new Response(playlist(10, ['s10']))
				})
			).resolves.toEqual(['s10.ts']);
			expect(fetchFromUrlMock).toHaveBeenCalledTimes(2);
		});

		it('streams raw TS when the portal refuses playlists', async () => {
			getStreamMock.mockImplementation(async (_id: string, format: string) => ({
				...source('main', `https://portal.test/${format}`),
				providerType: 'stalker'
			}));
			const chunk = tsSegment();
			fetchFromUrlMock.mockImplementation(async (url: string) => {
				if (url.endsWith('/hls')) {
					throw new ExternalServiceError('stalker', 'Upstream error: 406', 406);
				}
				return { response: new Response(chunk), finalUrl: url };
			});

			const { createHlsToTsStream } = await import('./HlsToTsConverter');
			const controller = new AbortController();
			const reader = createHlsToTsStream({
				lineupItemId: 'lineup-1',
				signal: controller.signal
			}).getReader();
			await expect(reader.read()).resolves.toEqual({ done: false, value: chunk });
			controller.abort();
		});
	});
});
