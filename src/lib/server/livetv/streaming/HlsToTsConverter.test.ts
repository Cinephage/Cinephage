import { createCipheriv } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ExternalServiceError } from '#lib/errors/index.js';
import {
	createAudioSegment,
	createProgramSegment,
	readClocks,
	readTransportStream
} from '../../../../test/fixtures/mpeg-ts.js';
import { ticksBetween, tsPackets } from './mpeg-ts';
import { ProviderBusyError } from './provider-busy';

const getStreamMock = vi.fn();
const invalidateMock = vi.fn();
const fetchFromUrlMock = vi.fn();
const resolveAndValidateUrlMock = vi.fn();
const fetchWithTimeoutMock = vi.fn();
class MockUnsafeUrlError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'UnsafeUrlError';
	}
}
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
	resolveAndValidateUrl: resolveAndValidateUrlMock,
	fetchWithTimeout: fetchWithTimeoutMock,
	UnsafeUrlError: MockUnsafeUrlError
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
		fetchWithTimeoutMock.mockImplementation(
			async (url: string, options: RequestInit & { allowPrivateLan?: boolean } = {}) => {
				const { allowPrivateLan = false, ...init } = options;
				const safety = await resolveAndValidateUrlMock(url, { allowPrivateLan });
				if (!safety?.safe) throw new MockUnsafeUrlError(safety?.reason ?? 'URL rejected');
				if (init.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
				return fetch(url, init);
			}
		);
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
		expect(fetchWithTimeoutMock).toHaveBeenCalled();
		expect(fetchWithTimeoutMock.mock.calls[0][1]).toMatchObject({
			redirect: 'manual',
			allowPrivateLan: false
		});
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

	describe('encrypted segments', () => {
		beforeEach(() => {
			vi.useFakeTimers();
			getStreamMock.mockResolvedValue(source('main'));
			fetchFromUrlMock.mockImplementation(async (url: string) => ({
				response: await fetch(url),
				finalUrl: url
			}));
		});

		afterEach(() => {
			vi.useRealTimers();
		});

		const source = (channelId: string) => ({
			url: `https://provider.test/${channelId}`,
			type: 'hls',
			channelId,
			providerType: 'm3u',
			providerHeaders: { Referer: 'https://provider.test/' }
		});

		const keyA = new Uint8Array(16).fill(0xa1);
		const keyB = new Uint8Array(16).fill(0xb2);
		const ivOf = (value: number) =>
			Buffer.from(value.toString(16).padStart(32, '0'), 'hex') as Buffer<ArrayBuffer>;

		function encrypt(data: Uint8Array, key: Uint8Array, iv: number): Uint8Array<ArrayBuffer> {
			const cipher = createCipheriv('aes-128-cbc', key, ivOf(iv));
			return new Uint8Array(Buffer.concat([cipher.update(data), cipher.final()]));
		}

		const playlist = (first: number, ...lines: string[]) =>
			[
				'#EXTM3U',
				'#EXT-X-TARGETDURATION:4',
				`#EXT-X-MEDIA-SEQUENCE:${first}`,
				...lines.map((line) => (line.startsWith('#') ? line : `#EXTINF:4,\n${line}`))
			].join('\n');

		const keyTag = (uri: string, more = '') => `#EXT-X-KEY:METHOD=AES-128,URI="${uri}"${more}`;

		type Answer = () => Response | Promise<Response>;
		const bytes = (data: Uint8Array) => () => new Response(data as Uint8Array<ArrayBuffer>);

		/** Converts for a while and tells what was asked for and what came out. */
		async function convert(ms: number, answers: Record<string, Answer>) {
			const requests: string[] = [];
			const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => {
				requests.push(url);
				return answers[url]?.() ?? new Response(null, { status: 404 });
			});
			vi.stubGlobal('fetch', fetchMock);

			const { createHlsToTsStream } = await import('./HlsToTsConverter');
			const controller = new AbortController();
			const reader = createHlsToTsStream({
				lineupItemId: 'lineup-1',
				signal: controller.signal
			}).getReader();
			const output: Uint8Array[] = [];
			const reading = (async () => {
				for (;;) {
					const { done, value } = await reader.read();
					if (done) return;
					output.push(value);
				}
			})();
			await vi.advanceTimersByTimeAsync(ms);
			controller.abort();
			await reading;
			const asked = (url: string) => requests.filter((request) => request === url).length;
			return { output, asked, requests, fetchMock };
		}

		it('decrypts each segment with the key and IV that apply to it', async () => {
			const main = playlist(
				10,
				keyTag('keys/a'),
				'https://cdn.test/1.ts',
				'https://cdn.test/2.ts',
				keyTag('https://keys.test/b', ',IV=0x2a'),
				'https://cdn.test/3.ts',
				'#EXT-X-KEY:METHOD=NONE',
				'https://cdn.test/4.ts'
			);

			const { output, asked, fetchMock } = await convert(1_000, {
				'https://provider.test/main': () => new Response(main),
				'https://provider.test/keys/a': bytes(keyA),
				'https://keys.test/b': bytes(keyB),
				'https://cdn.test/1.ts': bytes(encrypt(tsSegment(1), keyA, 10)),
				'https://cdn.test/2.ts': bytes(encrypt(tsSegment(2), keyA, 11)),
				'https://cdn.test/3.ts': bytes(encrypt(tsSegment(3), keyB, 0x2a)),
				'https://cdn.test/4.ts': bytes(tsSegment(4))
			});

			expect(output).toEqual([1, 2, 3, 4].map((fill) => tsSegment(fill)));
			expect(asked('https://provider.test/keys/a')).toBe(1);
			expect(asked('https://keys.test/b')).toBe(1);
			const keyRequest = fetchMock.mock.calls.find(([url]) => url === 'https://keys.test/b');
			expect(keyRequest?.[1]?.headers).toMatchObject({ Referer: 'https://provider.test/' });
		});

		it('takes the IV from the new numbers after the source starts to count anew', async () => {
			let requests = 0;
			const segment = (sequence: number) => bytes(encrypt(tsSegment(sequence), keyA, sequence));

			const { output } = await convert(9_000, {
				'https://provider.test/main': () =>
					new Response(
						requests++ === 0
							? playlist(90, keyTag('https://keys.test/a'), 'https://cdn.test/old.ts')
							: playlist(3, keyTag('https://keys.test/a'), 'https://cdn.test/new.ts')
					),
				'https://keys.test/a': bytes(keyA),
				'https://cdn.test/old.ts': segment(90),
				'https://cdn.test/new.ts': segment(3)
			});

			expect(output).toEqual([tsSegment(90), tsSegment(3)]);
		});

		it('skips a segment that does not decrypt and asks for the key again', async () => {
			const main = playlist(
				1,
				keyTag('https://keys.test/a'),
				'https://cdn.test/1.ts',
				'https://cdn.test/2.ts'
			);

			const { output, asked } = await convert(1_000, {
				'https://provider.test/main': () => new Response(main),
				'https://keys.test/a': bytes(keyA),
				// Not a whole number of blocks
				'https://cdn.test/1.ts': bytes(new Uint8Array(391)),
				'https://cdn.test/2.ts': bytes(encrypt(tsSegment(2), keyA, 2))
			});

			expect(output).toEqual([tsSegment(2)]);
			expect(asked('https://keys.test/a')).toBe(2);
		});

		it('keeps the place of a segment until its key comes', async () => {
			const main = playlist(
				1,
				keyTag('https://keys.test/a'),
				'https://cdn.test/1.ts',
				'https://cdn.test/2.ts'
			);
			let keyRequests = 0;

			const { output, asked } = await convert(3_000, {
				'https://provider.test/main': () => new Response(main),
				'https://keys.test/a': () =>
					keyRequests++ === 0 ? new Response(null, { status: 503 }) : new Response(keyA),
				'https://cdn.test/1.ts': bytes(encrypt(tsSegment(1), keyA, 1)),
				'https://cdn.test/2.ts': bytes(encrypt(tsSegment(2), keyA, 2))
			});

			expect(output).toEqual([tsSegment(1), tsSegment(2)]);
			expect(asked('https://keys.test/a')).toBe(2);
			expect(asked('https://cdn.test/1.ts')).toBe(1);
		});

		it.each([
			['is gone', () => new Response(null, { status: 404 })],
			['is too long', () => new Response(new Uint8Array(17))],
			['is too short', () => new Response(new Uint8Array(15))]
		])('gives up a segment whose key %s after a few cycles', async (_what, answer) => {
			const main = playlist(
				1,
				keyTag('https://keys.test/gone'),
				'https://cdn.test/1.ts',
				'#EXT-X-KEY:METHOD=NONE',
				'https://cdn.test/2.ts'
			);

			const { output, asked } = await convert(5_000, {
				'https://provider.test/main': () => new Response(main),
				'https://keys.test/gone': answer,
				'https://cdn.test/2.ts': bytes(tsSegment(2))
			});

			expect(output).toEqual([tsSegment(2)]);
			expect(asked('https://keys.test/gone')).toBe(3);
			expect(asked('https://cdn.test/1.ts')).toBe(0);
		});

		it('goes on with another source when one is protected', async () => {
			getStreamMock.mockImplementation(
				async (_id: string, _format: string, failed: ReadonlySet<string>) =>
					source(failed.has('main') ? 'backup' : 'main')
			);

			// Before a second try of the same source could get there
			const { output, requests } = await convert(1_500, {
				'https://provider.test/main': () =>
					new Response(
						playlist(
							1,
							'#EXT-X-KEY:METHOD=SAMPLE-AES,URI="https://keys.test/drm"',
							'https://cdn.test/drm.ts'
						)
					),
				'https://provider.test/backup': () =>
					new Response(playlist(1, 'https://cdn.test/clear.ts')),
				'https://cdn.test/clear.ts': bytes(tsSegment(5))
			});

			expect(output).toEqual([tsSegment(5)]);
			expect(requests).not.toContain('https://keys.test/drm');
			expect(requests).not.toContain('https://cdn.test/drm.ts');
			expect(loggingMocks.warn).toHaveBeenCalledWith(
				expect.objectContaining({ method: 'SAMPLE-AES', keyFormat: 'identity' }),
				'[HlsToTsConverter] The source is protected in a way that cannot be played'
			);
		});

		it('logs neither a key nor the query of its address', async () => {
			const uri = 'https://keys.test/a?token=secret-token';
			const main = playlist(1, keyTag(uri), 'https://cdn.test/1.ts');
			let keyRequests = 0;

			await convert(5_000, {
				'https://provider.test/main': () => new Response(main),
				[uri]: () => {
					if (keyRequests++ === 0) throw new TypeError(`Cannot request ${uri}`);
					return new Response(keyA);
				},
				// Decrypts to nothing that is known
				'https://cdn.test/1.ts': bytes(encrypt(new Uint8Array(32), keyA, 1))
			});

			const calls = Object.values(loggingMocks).flatMap((log) => log.mock.calls);
			const logged = JSON.stringify(calls);
			expect(logged).toContain('Segment key from keys.test: Cannot request <address>');
			expect(logged).not.toContain('secret-token');
			// A key would show as bytes, or written out as hex or base64
			const holdsBytes = (value: unknown): boolean =>
				value instanceof Uint8Array ||
				(typeof value === 'object' && value !== null && Object.values(value).some(holdsBytes));
			expect(holdsBytes(calls)).toBe(false);
			expect(logged.toLowerCase()).not.toMatch(/a1[ :]?a1/);
			expect(logged).not.toContain(Buffer.from(keyA).toString('base64').slice(0, 20));
		});

		it('gives a backup source its own attempts at a key', async () => {
			getStreamMock.mockImplementation(
				async (_id: string, _format: string, failed: ReadonlySet<string>) =>
					source(failed.has('main') ? 'backup' : 'main')
			);
			let keyRequests = 0;
			const one = (name: string) => () =>
				new Response(
					playlist(1, keyTag(`https://keys.test/${name}`), `https://cdn.test/${name}.ts`)
				);

			const { output } = await convert(20_000, {
				'https://provider.test/main': one('main'),
				'https://provider.test/backup': one('backup'),
				'https://keys.test/backup': () =>
					keyRequests++ === 0 ? new Response(null, { status: 503 }) : new Response(keyA),
				'https://cdn.test/backup.ts': bytes(encrypt(tsSegment(1), keyA, 1))
			});

			expect(output).toEqual([tsSegment(1)]);
		});

		it('gives another key its own attempts', async () => {
			const main = playlist(
				1,
				keyTag('https://keys.test/gone'),
				'https://cdn.test/1.ts',
				keyTag('https://keys.test/b'),
				'https://cdn.test/2.ts'
			);
			let keyRequests = 0;

			const { output } = await convert(9_000, {
				'https://provider.test/main': () => new Response(main),
				'https://keys.test/b': () =>
					keyRequests++ === 0 ? new Response(null, { status: 503 }) : new Response(keyB),
				'https://cdn.test/2.ts': bytes(encrypt(tsSegment(2), keyB, 2))
			});

			expect(output).toEqual([tsSegment(2)]);
		});

		it('counts anew after a segment was delivered', async () => {
			const main = playlist(
				1,
				keyTag('https://keys.test/a'),
				'https://cdn.test/1.ts',
				'#EXT-X-KEY:METHOD=NONE',
				'https://cdn.test/2.ts',
				keyTag('https://keys.test/a'),
				'https://cdn.test/3.ts'
			);
			let keyRequests = 0;

			const { output } = await convert(9_000, {
				'https://provider.test/main': () => new Response(main),
				// There on the fifth request: one more than the first segment took
				'https://keys.test/a': () =>
					++keyRequests < 5 ? new Response(null, { status: 503 }) : new Response(keyA),
				'https://cdn.test/2.ts': bytes(tsSegment(2)),
				'https://cdn.test/3.ts': bytes(encrypt(tsSegment(3), keyA, 3))
			});

			expect(output).toEqual([tsSegment(2), tsSegment(3)]);
		});

		it('gives up a segment whose key has a new address each time', async () => {
			let playlists = 0;
			const answers: Record<string, Answer> = {
				'https://provider.test/main': () =>
					new Response(
						playlist(
							1,
							keyTag(`https://keys.test/a?token=${playlists++}`),
							'https://cdn.test/1.ts',
							'#EXT-X-KEY:METHOD=NONE',
							'https://cdn.test/2.ts'
						)
					),
				'https://cdn.test/2.ts': bytes(tsSegment(2))
			};

			const { output } = await convert(5_000, answers);

			expect(output).toEqual([tsSegment(2)]);
		});

		it('asks once a cycle for a key it gave up on, however many segments use it', async () => {
			const names = Array.from({ length: 20 }, (_, index) => `https://cdn.test/${index}.ts`);
			const main = playlist(0, keyTag('https://keys.test/gone'), ...names, '#EXT-X-ENDLIST');

			const { asked } = await convert(5_000, {
				'https://provider.test/main': () => new Response(main)
			});

			expect(asked('https://keys.test/gone')).toBe(3);
		});

		it('plays a key sent compressed, whose declared length is the larger one', async () => {
			const main = playlist(1, keyTag('https://keys.test/a'), 'https://cdn.test/1.ts');

			const { output } = await convert(1_000, {
				'https://provider.test/main': () => new Response(main),
				// fetch hands on the decoded body with the headers as they were sent
				'https://keys.test/a': () =>
					new Response(keyA, {
						headers: { 'Content-Encoding': 'gzip', 'Content-Length': '36' }
					}),
				'https://cdn.test/1.ts': bytes(encrypt(tsSegment(1), keyA, 1))
			});

			expect(output).toEqual([tsSegment(1)]);
		});

		it('stops reading a compressed key that does not end', async () => {
			const cancel = vi.fn();
			let pulls = 0;
			vi.stubGlobal(
				'fetch',
				vi.fn(
					async () =>
						new Response(
							new ReadableStream<Uint8Array>({
								pull: (controller) => {
									pulls++;
									controller.enqueue(new Uint8Array(8));
								},
								cancel
							}),
							{ headers: { 'Content-Encoding': 'gzip' } }
						)
				)
			);
			const { fetchClearSegment } = await import('./HlsToTsConverter');

			await expect(
				fetchClearSegment(encrypted('https://keys.test/a'), new Map(), {})
			).rejects.toThrow('exceeds the maximum allowed size');
			expect(cancel).toHaveBeenCalled();
			// Three pieces of eight bytes pass a key, and the stream reads one ahead
			expect(pulls).toBeLessThan(6);
		});

		const encrypted = (uri: string) => ({
			url: 'https://cdn.test/1.ts',
			duration: 4,
			sequence: 1,
			encryption: { uri, iv: new Uint8Array(ivOf(1)) }
		});

		it('keeps no more than sixteen keys', async () => {
			vi.stubGlobal(
				'fetch',
				vi.fn(async (url: string) =>
					url.startsWith('https://keys.test/')
						? new Response(keyA)
						: new Response(encrypt(tsSegment(), keyA, 1))
				)
			);
			const { fetchClearSegment } = await import('./HlsToTsConverter');
			const keys = new Map<string, Uint8Array>();

			for (let index = 0; index < 17; index++) {
				await fetchClearSegment(encrypted(`https://keys.test/${index}`), keys, {});
			}

			expect(keys.size).toBe(16);
			expect(keys.has('https://keys.test/0')).toBe(false);
		});

		it('ends the stream when the only source is protected', async () => {
			const main = playlist(
				1,
				'#EXT-X-KEY:METHOD=SAMPLE-AES,URI="https://keys.test/drm"',
				'https://cdn.test/drm.ts'
			);
			// Like the real cache, which has nothing to give once every source is left out
			getStreamMock.mockImplementation(
				async (_id: string, _format: string, failed: ReadonlySet<string>) => {
					if (failed.has('main')) throw new Error('No source left');
					return source('main');
				}
			);
			fetchFromUrlMock.mockImplementation(async (url: string) => ({
				response: new Response(main),
				finalUrl: url
			}));
			vi.stubGlobal(
				'fetch',
				vi.fn(async () => new Response(main))
			);
			const { createHlsToTsStream } = await import('./HlsToTsConverter');

			const read = createHlsToTsStream({ lineupItemId: 'lineup-1' })
				.getReader()
				.read()
				.catch((error: Error) => error.message);
			await vi.advanceTimersByTimeAsync(60_000);

			await expect(read).resolves.toContain('cannot be played');
		});

		it('does not follow a key address to a private one', async () => {
			resolveAndValidateUrlMock.mockImplementation(async (url: string) => ({
				safe: !url.startsWith('https://private.test/')
			}));
			const fetchMock = vi.fn(
				async () =>
					new Response(null, {
						status: 302,
						headers: { Location: 'https://private.test/key' }
					})
			);
			vi.stubGlobal('fetch', fetchMock);
			const { fetchClearSegment } = await import('./HlsToTsConverter');

			await expect(
				fetchClearSegment(encrypted('https://keys.test/a'), new Map(), {})
			).rejects.toThrow('HLS URL blocked');
			expect(fetchMock).toHaveBeenCalledTimes(1);
		});

		it('passes an abort during a key request on as an abort', async () => {
			const controller = new AbortController();
			vi.stubGlobal(
				'fetch',
				vi.fn(async () => {
					controller.abort();
					throw new DOMException('Aborted', 'AbortError');
				})
			);
			const { fetchClearSegment } = await import('./HlsToTsConverter');

			await expect(
				fetchClearSegment(encrypted('https://keys.test/a'), new Map(), {
					signal: controller.signal
				})
			).rejects.toMatchObject({ name: 'AbortError' });
		});
	});
});

describe('HlsToTsConverter program layout', () => {
	const programme = { pmtPid: 0x1000, streams: [picture(0x100), sound(0x101)] };
	const advert = { pmtPid: 0x20, streams: [sound(0x101), picture(0x102)] };

	function picture(pid: number) {
		return { type: 0x1b, pid };
	}

	function sound(pid: number) {
		return { type: 0x0f, pid };
	}

	beforeEach(() => {
		vi.useFakeTimers();
		vi.clearAllMocks();
		resolveAndValidateUrlMock.mockResolvedValue({ safe: true });
		fetchWithTimeoutMock.mockImplementation(
			async (url: string, options: RequestInit & { allowPrivateLan?: boolean } = {}) => {
				const { allowPrivateLan = false, ...init } = options;
				const safety = await resolveAndValidateUrlMock(url, { allowPrivateLan });
				if (!safety?.safe) throw new MockUnsafeUrlError(safety?.reason ?? 'URL rejected');
				if (init.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
				return fetch(url, init);
			}
		);
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllGlobals();
	});

	/** A playlist of one-second segments; `|` marks a discontinuity. */
	function playlist(names: string): string {
		const lines = names
			.split(' ')
			.map((name) => (name === '|' ? '#EXT-X-DISCONTINUITY' : `#EXTINF:1,\n${name}.ts`));
		return ['#EXTM3U', '#EXT-X-TARGETDURATION:1', ...lines, '#EXT-X-ENDLIST'].join('\n');
	}

	/** Segments of the programme and of advertisements; each muxer counts on its own. */
	function segments(layouts: Record<string, Parameters<typeof createProgramSegment>[0]>) {
		const counters = new Map<number | undefined, Map<number, number>>();
		return Object.fromEntries(
			Object.entries(layouts).map(([name, layout], index) => {
				const own = counters.get(layout?.pmtPid) ?? new Map<number, number>();
				counters.set(layout?.pmtPid, own);
				const segment = createProgramSegment({
					time: index * 90_000,
					...layout,
					frames: 25,
					counters: own
				});
				return [`https://cdn.test/${name}.ts`, segment];
			})
		);
	}

	/** What a player gets in a few seconds, one chunk for each segment */
	async function convert(
		answers: Record<string, Uint8Array | string | (() => string)>,
		initial?: string
	): Promise<Uint8Array[]> {
		vi.stubGlobal(
			'fetch',
			vi.fn(async (url: string) => {
				const known = answers[url];
				const answer = typeof known === 'function' ? known() : known;
				return answer ? new Response(answer as BodyInit) : new Response(null, { status: 502 });
			})
		);
		const { createHlsToTsStream } = await import('./HlsToTsConverter');
		const controller = new AbortController();
		const reader = createHlsToTsStream({
			lineupItemId: 'lineup-1',
			signal: controller.signal,
			initialPlaylist: initial
				? {
						text: initial,
						url: 'https://cdn.test/main.m3u8',
						finalUrl: 'https://cdn.test/main.m3u8',
						channelId: 'main',
						providerType: 'm3u'
					}
				: undefined
		}).getReader();
		const output: Uint8Array[] = [];
		const reading = (async () => {
			for (;;) {
				const { done, value } = await reader.read();
				if (done) return;
				output.push(value);
			}
		})();
		await vi.advanceTimersByTimeAsync(10_000);
		controller.abort();
		await reading;
		return output;
	}

	/** A segment with the counters of its packets set to 0 */
	function uncounted(segment: Uint8Array | string) {
		const copy = Buffer.from(segment as Uint8Array);
		for (let at = 3; at < copy.length; at += 188) copy[at] &= 0xf0;
		return copy;
	}

	/** One program from start to end, as the first chunk describes it */
	function expectOneLayout(output: Uint8Array[]) {
		const { tables, units } = readTransportStream(Buffer.concat(output));
		const [first] = readTransportStream(output[0]).tables;
		expect(tables.map(({ pcrPid, streams }) => ({ pcrPid, streams }))).toEqual(
			tables.map(() => ({ pcrPid: first.pcrPid, streams: first.streams }))
		);
		expect(new Set(units.map(({ pid }) => pid))).toEqual(new Set([0x100, 0x101]));
		return units;
	}

	it('keeps one layout through advertisements with other PIDs', async () => {
		// The first advertisement has packets to drop, so it gets shorter.
		const a0 = { ...advert, unlisted: [0x300] };
		const answers = segments({ p0: programme, a0, a1: advert, p1: programme });

		const output = await convert(answers, playlist('p0 | a0 a1 | p1'));

		expect(output).toHaveLength(4);
		const units = expectOneLayout(output.slice(0, 3));
		expect(units.filter(({ pid }) => pid === 0x100)).toHaveLength(75);
		// Back in the programme only the counters are not the source's.
		expect(uncounted(output[3])).toEqual(uncounted(answers['https://cdn.test/p1.ts']));
		expect(loggingMocks.debug).toHaveBeenCalledWith(
			expect.objectContaining({ sequence: 1, size: output[1].byteLength }),
			'[HlsToTsConverter] Segment delivered'
		);
		expect(output[1].byteLength).not.toBe(answers['https://cdn.test/a0.ts'].byteLength);
	});

	it('names the channel when a segment cannot be mapped', async () => {
		const other = { pmtPid: 0x20, streams: [{ type: 0x24, pid: 0x102 }, sound(0x101)] };
		const answers = segments({ p0: programme, a0: other });

		const output = await convert(answers, playlist('p0 | a0'));

		expect(output).toEqual(Object.values(answers));
		expect(loggingMocks.warn).toHaveBeenCalledWith(
			expect.objectContaining({ lineupItemId: 'lineup-1' }),
			expect.stringContaining('[ProgramLayout]')
		);
	});

	it('keeps one layout when the sound comes apart from the pictures', async () => {
		const videoOnly = (pmtPid: number, pid: number) => ({ pmtPid, streams: [picture(pid)] });
		// The advertisement has its picture where the sound was put so far.
		const answers = segments({
			p0: videoOnly(0x1000, 0x100),
			a0: videoOnly(0x20, 0x101),
			// One that brings its sound along, on PIDs of its own
			a1: { pmtPid: 0x30, streams: [picture(0x103), sound(0x104)] },
			p1: videoOnly(0x1000, 0x100)
		});
		const sounds = Object.fromEntries(
			[0, 1, 2, 3].map((index) => [
				`https://cdn.test/s${index}.ts`,
				createAudioSegment({ time: index * 90_000, first: index * 100, frames: 47 })
			])
		);
		const master = [
			'#EXTM3U',
			'#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="Main",URI="sound.m3u8"',
			'#EXT-X-STREAM-INF:BANDWIDTH=1000,AUDIO="a"',
			'video.m3u8'
		].join('\n');

		const output = await convert(
			{
				...answers,
				...sounds,
				'https://cdn.test/video.m3u8': playlist('p0 | a0 a1 | p1'),
				'https://cdn.test/sound.m3u8': playlist('s0 | s1 s2 | s3')
			},
			master
		);

		expect(output).toHaveLength(4);
		const units = expectOneLayout(output);
		expect(units.filter(({ pid }) => pid === 0x101).length).toBeGreaterThan(30);
	});

	it('keeps the layout when a backup source takes over', async () => {
		const answers = segments({ m0: programme, b0: advert, b1: advert });
		const source = (channelId: string) => ({
			url: `https://provider.test/${channelId}`,
			type: 'hls',
			channelId,
			providerType: 'm3u',
			providerHeaders: {}
		});
		getStreamMock.mockResolvedValueOnce(source('main')).mockResolvedValue(source('backup'));
		fetchFromUrlMock.mockImplementation(async (url: string) => ({
			response: new Response(
				playlist(
					url.endsWith('/main') ? 'https://cdn.test/m0' : 'https://cdn.test/b0 https://cdn.test/b1'
				)
			),
			finalUrl: url
		}));

		const output = await convert(answers);

		expect(output).toHaveLength(3);
		expectOneLayout(output);
	});

	it('forgets how it rewrote the old source when a backup takes over', async () => {
		const answers = segments({ m0: programme, m1: advert, b0: advert, b1: advert });
		// The backup starts in the middle of its stream: no tables yet.
		const bare = answers['https://cdn.test/b0.ts'].slice(2 * 188);
		answers['https://cdn.test/b0.ts'] = bare;
		const source = (channelId: string) => ({
			url: `https://provider.test/${channelId}`,
			type: 'hls',
			channelId,
			providerType: 'm3u',
			providerHeaders: {}
		});
		getStreamMock.mockResolvedValueOnce(source('main')).mockResolvedValue(source('backup'));
		fetchFromUrlMock.mockImplementation(async (url: string) => {
			const names = url.endsWith('/main') ? ['m0', 'm1'] : ['b0', 'b1'];
			return {
				response: new Response(playlist(names.map((name) => `https://cdn.test/${name}`).join(' '))),
				finalUrl: url
			};
		});

		const output = await convert(answers);

		expect(output).toHaveLength(4);
		expectOneLayout(output.slice(0, 2));
		expect(uncounted(output[2])).toEqual(uncounted(bare));
		const [table] = readTransportStream(output[3]).tables;
		expect(table).toEqual(readTransportStream(output[0]).tables[0]);
	});

	it('sends a stream that never changes its layout byte for byte', async () => {
		const answers = segments({ p0: programme, p1: programme, p2: programme });

		const output = await convert(answers, playlist('p0 p1 | p2'));

		expect(output).toEqual(Object.values(answers));
	});

	describe('time stamps', () => {
		const SECOND = 90_000;
		const FRAME = 3600;
		const at = (seconds: number, layout = programme) => ({ ...layout, time: seconds * SECOND });
		const source = (channelId: string, providerType = 'm3u') => ({
			url: `https://provider.test/${channelId}`,
			type: 'hls',
			channelId,
			providerType,
			providerHeaders: {}
		});

		/** A playlist that goes on, with what stands in its head */
		const live = (head: string, names: string) =>
			playlist(names)
				.replace('#EXTM3U', `#EXTM3U\n${head}`)
				.replaceAll(/^(\w+\.ts)$/gm, 'https://cdn.test/$1')
				.replace('TARGETDURATION:1', 'TARGETDURATION:4')
				.replace('#EXT-X-ENDLIST', '');

		/** All steps of the decoding times, for each stream, and of the clock, in frames */
		function stepsOf(output: Uint8Array[]) {
			const whole = Buffer.concat(output);
			const { units } = readTransportStream(whole);
			const timesOf = (wanted: number) =>
				units.filter(({ pid }) => pid === wanted).map(({ decoded }) => decoded);
			const clocks = readClocks(whole).map(({ time }) => time);
			return [timesOf(0x100), timesOf(0x101), clocks].map((times) =>
				times.slice(1).map((time, index) => ticksBetween(times[index], time) / FRAME)
			);
		}

		/** One timeline for picture, sound and clock: a frame follows on each frame. */
		function expectOneTimeline(output: Uint8Array[], segmentCount: number) {
			expect(output).toHaveLength(segmentCount);
			for (const steps of stepsOf(output)) {
				expect(steps).toEqual(Array(segmentCount * 25 - 1).fill(1));
			}
		}

		it.each([
			['two short advertisements', 'p0 | x0 | y0 | p1', 4],
			['two longer ones', 'p0 | x0 x1 | y0 y1 | p1', 6]
		])('run on through %s that start at the same time', async (_what, names, count) => {
			const answers = segments({
				p0: at(5000),
				x0: at(0, advert),
				x1: at(1, advert),
				y0: at(0, advert),
				y1: at(1, advert),
				p1: at(5030)
			});

			const output = await convert(answers, playlist(names));

			expectOneTimeline(output, count);
			// The first stretch keeps its times.
			const [first] = readTransportStream(output[0]).units;
			expect(first.decoded).toBe(5000 * SECOND);
			expect(loggingMocks.warn).not.toHaveBeenCalledWith(
				expect.anything(),
				expect.stringMatching(/ProgramTimeline|ProgramLayout/)
			);
		});

		it('run on when a backup source takes over', async () => {
			const answers = segments({ m0: at(5000), b0: at(70, advert), b1: at(71, advert) });
			getStreamMock.mockResolvedValueOnce(source('main')).mockResolvedValue(source('backup'));
			fetchFromUrlMock.mockImplementation(async (url: string) => ({
				response: new Response(url.endsWith('/main') ? live('', 'm0') : live('', 'b0 b1')),
				finalUrl: url
			}));

			expectOneTimeline(await convert(answers), 3);
		});

		it('run on when the source starts to number its segments anew', async () => {
			const answers = segments({ m0: at(5000), r0: at(0), r1: at(1) });
			let requests = 0;
			const main = () =>
				requests++ === 0
					? live('#EXT-X-MEDIA-SEQUENCE:900', 'm0')
					: live('#EXT-X-MEDIA-SEQUENCE:3', 'r0 r1');

			expectOneTimeline(
				await convert({ ...answers, 'https://cdn.test/main.m3u8': main }, main()),
				3
			);
		});

		it('run on when the first segment of a stretch cannot be had', async () => {
			const answers = segments({ p0: at(5000), a1: at(1, advert), a2: at(2, advert) });
			expectOneTimeline(await convert(answers, playlist('p0 | a0 a1 a2')), 3);
		});

		it('run on when the mark of a stretch left the playlist unseen', async () => {
			const answers = segments({ p0: at(5000), a5: at(5, advert), a6: at(6, advert) });
			let requests = 0;
			const main = () =>
				requests++ === 0
					? live('#EXT-X-MEDIA-SEQUENCE:0\n#EXT-X-DISCONTINUITY-SEQUENCE:7', 'p0')
					: live('#EXT-X-MEDIA-SEQUENCE:6\n#EXT-X-DISCONTINUITY-SEQUENCE:8', 'a5 a6');

			expectOneTimeline(
				await convert({ ...answers, 'https://cdn.test/main.m3u8': main }, main()),
				3
			);
		});

		it('keep the gap of a segment that is missing', async () => {
			const answers = segments({ p0: at(0), p2: at(2) });

			const output = await convert(answers, playlist('p0 p1 p2'));

			expect(output).toEqual(Object.values(answers));
		});

		it.each([
			['gets a discontinuity number', '#EXT-X-DISCONTINUITY-SEQUENCE:7', '', 'p0', 'p0 p1'],
			['loses its discontinuity number', '', '#EXT-X-DISCONTINUITY-SEQUENCE:7', 'p0', 'p0 p1'],
			['has marks but no number', '', '', 'n0 | o0 | p0', 'o0 | p0 p1']
		])('keep a gap when the playlist %s', async (_what, later, earlier, first, second) => {
			const answers = segments({ n0: at(0), o0: at(1), p0: at(2), p1: at(9) });
			let requests = 0;
			const head = (sequence: number, line: string) => `#EXT-X-MEDIA-SEQUENCE:${sequence}\n${line}`;
			const main = () =>
				requests++ === 0
					? live(head(5, earlier), first)
					: live(head(first === 'p0' ? 5 : 6, later), second);

			const output = await convert({ ...answers, 'https://cdn.test/main.m3u8': main }, main());

			const [steps] = stepsOf(output);
			expect(steps.filter((step) => step !== 1)).toEqual([6 * 25 + 1]);
		});

		it('keep such a gap also within a stretch that was moved', async () => {
			const answers = segments({ p0: at(5000), x0: at(0, advert), x2: at(2, advert) });

			const output = await convert(answers, playlist('p0 | x0 x1 x2'));

			const [steps] = stepsOf(output);
			expect(steps.filter((step) => step !== 1)).toEqual([26]);
		});

		it.each([
			['other PIDs', 0x201, 0x202],
			['the same PIDs the other way round', 0x100, 0x101]
		])(
			'are joined stream by stream also when an advertisement has %s',
			async (_what, soundPid, picturePid) => {
				const other = { pmtPid: 0x20, streams: [sound(soundPid), picture(picturePid)] };
				const answers = segments({ p0: at(5000), x0: at(0, other) });
				/** Takes the first or the last unit of a stream out of a segment. */
				const without = (name: string, wanted: number, which: 'first' | 'last') => {
					const url = `https://cdn.test/${name}.ts`;
					const segment = answers[url];
					const packets = [...tsPackets(segment)].filter(({ pid }) => pid === wanted);
					const starts = packets.filter(({ starts }) => starts).map(({ offset }) => offset);
					const [from, to] = which === 'first' ? starts : [starts.at(-1)!, Infinity];
					const dropped = packets
						.map(({ offset }) => offset)
						.filter((offset) => offset >= from && offset < to);
					answers[url] = new Uint8Array(
						segment.filter((_byte, index) => !dropped.includes(index - (index % 188)))
					);
				};
				// The sound ends a frame earlier, and then begins a frame earlier.
				without('p0', 0x101, 'last');
				without('x0', picturePid, 'first');

				const output = await convert(answers, playlist('p0 | x0'));

				const [pictures, sounds] = stepsOf(output);
				expect(pictures).toEqual(Array(48).fill(1));
				expect(sounds).toEqual(Array(48).fill(1));
			}
		);

		it('stay as they are when a playlist is only opened again', async () => {
			// A portal: each request needs a new address. No mark, so the gap is the source's own.
			const answers = segments({ p0: at(0), p1: at(9) });
			getStreamMock.mockResolvedValue(source('portal', 'stalker'));
			let requests = 0;
			fetchFromUrlMock.mockImplementation(async (url: string) => ({
				response: new Response(live('', requests++ === 0 ? 'p0' : 'p0 p1')),
				finalUrl: url
			}));

			expect(await convert(answers)).toEqual(Object.values(answers));
			expect(requests).toBeGreaterThan(1);
		});

		it('stay as they are after a source that sends one TS stream', async () => {
			const answers = segments({ m0: at(5000), raw: at(100), n0: at(0) });
			const raw = answers['https://cdn.test/raw.ts'] as Uint8Array<ArrayBuffer>;
			getStreamMock
				.mockResolvedValueOnce(source('main'))
				.mockResolvedValueOnce(source('raw'))
				.mockResolvedValue(source('next'));
			fetchFromUrlMock.mockImplementation(async (url: string) => {
				if (url.endsWith('/raw')) return { response: new Response(raw), finalUrl: url };
				return {
					response: new Response(live('', url.endsWith('/main') ? 'm0' : 'n0')),
					finalUrl: url
				};
			});

			expect(await convert(answers)).toEqual(Object.values(answers));
		});
	});
});
