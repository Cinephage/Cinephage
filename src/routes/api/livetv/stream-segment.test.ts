import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const fetchWithTimeoutMock = vi.fn();
const resolveAndValidateUrlMock = vi.fn();
const refreshStreamMock = vi.fn();
const debugMock = vi.fn();

vi.mock('#lib/logging/index.js', () => ({
	createChildLogger: () => ({ debug: debugMock, info: vi.fn(), warn: vi.fn(), error: vi.fn() })
}));

vi.mock('#lib/server/http/ssrf-protection.js', () => ({
	resolveAndValidateUrl: resolveAndValidateUrlMock,
	fetchWithTimeout: fetchWithTimeoutMock
}));

vi.mock('#lib/server/livetv/streaming/StreamUrlCache.js', () => ({
	HLS_STREAM_TIMEOUT_MS: 20_000,
	getStreamUrlCache: () => ({
		getCached: vi.fn(),
		allowsPrivateLan: vi.fn().mockReturnValue(false),
		isValid: vi.fn().mockReturnValue(true),
		refreshStream: refreshStreamMock,
		// These tests exercise proxy mechanics against provider.test; the
		// host-binding rule has its own coverage in livetv-host-binding.test.ts.
		allowHost: vi.fn(),
		allowHostsFromPlaylist: vi.fn(),
		hasAllowedHosts: vi.fn().mockReturnValue(true),
		isHostAllowed: vi.fn().mockReturnValue(true)
	})
}));

describe('Live TV segment proxy', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		resolveAndValidateUrlMock.mockResolvedValue({ safe: true });
	});

	it('passes through a TS response body without buffering when the path looks like HLS', async () => {
		// Two well-formed TS packets - the smallest body the camo sniff chain
		// accepts as valid MPEG-TS and streams through unmodified.
		const segment = new Uint8Array(376);
		for (let packet = 0; packet < 2; packet++) {
			segment[packet * 188] = 0x47;
			segment.fill(0x10, packet * 188 + 1, (packet + 1) * 188);
		}
		fetchWithTimeoutMock.mockResolvedValue(
			new Response(segment, {
				status: 200,
				headers: { 'Content-Type': 'application/octet-stream' }
			})
		);

		const { GET } = await import('./stream/[lineupId]/[...path]/+server');
		const response = await GET({
			params: { lineupId: 'lineup-1', path: 'playlist.m3u8' },
			url: new URL(
				'http://cinephage.test/api/livetv/stream/lineup-1/playlist.m3u8?url=https%3A%2F%2Fprovider.test%2Fstream'
			),
			request: new Request('http://cinephage.test/api/livetv/stream/lineup-1/playlist.m3u8')
		} as Parameters<typeof GET>[0]);

		expect(response.headers.get('Content-Type')).toBe('video/mp2t');
		expect(new Uint8Array(await response.arrayBuffer())).toEqual(segment);
	});

	it('unwraps a camouflaged PNG-wrapped TS segment and reports video/mp2t', async () => {
		const ts = new Uint8Array(376);
		for (let packet = 0; packet < 2; packet++) {
			ts[packet * 188] = 0x47;
			ts.fill(0x20, packet * 188 + 1, (packet + 1) * 188);
		}
		const pngChunk = (type: string, data: Uint8Array) => {
			const header = new Uint8Array(8);
			header.set(new TextEncoder().encode(type), 4);
			new DataView(header.buffer).setUint32(0, data.byteLength);
			const out = new Uint8Array(12 + data.byteLength);
			out.set(header, 0);
			out.set(data, 8);
			return out;
		};
		const ihdr = new Uint8Array(13);
		new DataView(ihdr.buffer).setUint32(0, 4);
		new DataView(ihdr.buffer).setUint32(4, 4);
		ihdr[8] = 8;
		ihdr[9] = 2;
		const container = new Uint8Array(8 + 25 + 12 + ts.byteLength);
		container.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
		container.set(pngChunk('IHDR', ihdr), 8);
		container.set(pngChunk('IEND', new Uint8Array(0)), 8 + 25);
		container.set(ts, 8 + 25 + 12);
		fetchWithTimeoutMock.mockResolvedValue(
			new Response(container, {
				status: 200,
				headers: { 'Content-Type': 'image/png' }
			})
		);

		const { GET } = await import('./stream/[lineupId]/[...path]/+server');
		const response = await GET({
			params: { lineupId: 'lineup-1', path: 'segment.ts' },
			url: new URL(
				'http://cinephage.test/api/livetv/stream/lineup-1/segment.ts?url=https%3A%2F%2Fprovider.test%2Fsegment'
			),
			request: new Request('http://cinephage.test/api/livetv/stream/lineup-1/segment.ts')
		} as Parameters<typeof GET>[0]);

		// The upstream image/* content type must not leak through: the payload
		// delivered is the unwrapped MPEG-TS.
		expect(response.headers.get('Content-Type')).toBe('video/mp2t');
		expect(new Uint8Array(await response.arrayBuffer())).toEqual(ts);
	});

	it('passes the incoming request signal to upstream segment fetches', async () => {
		fetchWithTimeoutMock.mockResolvedValue(new Response(new Uint8Array([0x47]), { status: 200 }));
		const controller = new AbortController();
		const { GET } = await import('./stream/[lineupId]/[...path]/+server');
		await GET({
			params: { lineupId: 'lineup-1', path: 'channel' },
			url: new URL(
				'http://cinephage.test/api/livetv/stream/lineup-1/channel?url=https%3A%2F%2Fprovider.test%2Flive%2Fchannel'
			),
			request: new Request('http://cinephage.test/api/livetv/stream/lineup-1/channel', {
				signal: controller.signal
			})
		} as Parameters<typeof GET>[0]);

		expect(fetchWithTimeoutMock.mock.calls[0][1].signal).not.toBe(controller.signal);
		controller.abort();
		expect(fetchWithTimeoutMock.mock.calls[0][1].signal.aborted).toBe(true);
	});

	it('cancels a chunked segment body when it exceeds 50 MiB', async () => {
		const cancelMock = vi.fn();
		const body = new ReadableStream<Uint8Array>({
			pull(controller) {
				controller.enqueue(new Uint8Array(25 * 1024 * 1024));
				if (controller.desiredSize !== null && controller.desiredSize < 0) controller.close();
			},
			cancel: cancelMock
		});
		fetchWithTimeoutMock.mockResolvedValue(new Response(body, { status: 200 }));

		const { GET } = await import('./stream/[lineupId]/[...path]/+server');
		const response = await GET({
			params: { lineupId: 'lineup-1', path: 'channel' },
			url: new URL(
				'http://cinephage.test/api/livetv/stream/lineup-1/channel?url=https%3A%2F%2Fprovider.test%2Flive%2Fchannel'
			),
			request: new Request('http://cinephage.test/api/livetv/stream/lineup-1/channel')
		} as Parameters<typeof GET>[0]);

		await expect(response.arrayBuffer()).rejects.toThrow();
		expect(cancelMock).toHaveBeenCalled();
	});

	it('ends a segment whose source goes silent half way', async () => {
		vi.useFakeTimers();
		try {
			const cancelMock = vi.fn();
			const piece = new Uint8Array(188 * 4).fill(0x47);
			let pieces = 0;
			const body = new ReadableStream<Uint8Array>({
				async pull(controller) {
					// Slow is fine: only silence is not.
					if (pieces++ >= 3) return new Promise(() => {});
					await new Promise((resolve) => setTimeout(resolve, 4000));
					controller.enqueue(piece);
				},
				cancel: cancelMock
			});
			fetchWithTimeoutMock.mockResolvedValue(
				new Response(body, { status: 200, headers: { 'Content-Type': 'video/mp2t' } })
			);

			const { GET } = await import('./stream/[lineupId]/[...path]/+server');
			const response = await GET({
				params: { lineupId: 'lineup-1', path: 'segment.ts' },
				url: new URL(
					'http://cinephage.test/api/livetv/stream/lineup-1/segment.ts?url=https%3A%2F%2Fprovider.test%2Fsegment'
				),
				request: new Request('http://cinephage.test/api/livetv/stream/lineup-1/segment.ts')
			} as Parameters<typeof GET>[0]);

			const reader = response.body!.getReader();
			let received = 0;
			const ended = (async () => {
				for (;;) {
					const { done, value } = await reader.read();
					if (done) return;
					received += value.byteLength;
				}
			})().catch((error: Error) => error.message);

			await vi.advanceTimersByTimeAsync(12_000);
			expect(received).toBe(3 * piece.byteLength);
			await vi.advanceTimersByTimeAsync(5000);
			expect(await ended).toBe('The source stopped sending');
			expect(cancelMock).toHaveBeenCalledOnce();
		} finally {
			vi.useRealTimers();
		}
	});

	it('rejects a redirect loop after cancelling each redirect response', async () => {
		const cancelMock = vi.fn();
		fetchWithTimeoutMock.mockResolvedValue(
			new Response(new ReadableStream<Uint8Array>({ cancel: cancelMock }), {
				status: 302,
				headers: { Location: 'https://provider.test/live/channel' }
			})
		);

		const { GET } = await import('./stream/[lineupId]/[...path]/+server');
		const response = await GET({
			params: { lineupId: 'lineup-1', path: 'channel' },
			url: new URL(
				'http://cinephage.test/api/livetv/stream/lineup-1/channel?url=https%3A%2F%2Fprovider.test%2Flive%2Fchannel'
			),
			request: new Request('http://cinephage.test/api/livetv/stream/lineup-1/channel')
		} as Parameters<typeof GET>[0]);

		expect(response.status).toBe(508);
		expect(cancelMock).toHaveBeenCalled();
	});

	it('cancels the body when a redirect Location is malformed', async () => {
		const cancelMock = vi.fn();
		fetchWithTimeoutMock.mockResolvedValue(
			new Response(new ReadableStream<Uint8Array>({ cancel: cancelMock }), {
				status: 302,
				headers: { Location: 'http://[' }
			})
		);
		const { GET } = await import('./stream/[lineupId]/[...path]/+server');
		const response = await GET({
			params: { lineupId: 'lineup-1', path: 'channel' },
			url: new URL(
				'http://cinephage.test/api/livetv/stream/lineup-1/channel?url=https%3A%2F%2Fprovider.test%2Flive%2Fchannel'
			),
			request: new Request('http://cinephage.test/api/livetv/stream/lineup-1/channel')
		} as Parameters<typeof GET>[0]);

		expect(response.status).toBe(502);
		expect(cancelMock).toHaveBeenCalled();
	});

	it('does not wait through retry backoff after the client disconnects', async () => {
		vi.useFakeTimers();
		try {
			fetchWithTimeoutMock.mockResolvedValue(new Response(null, { status: 503 }));
			const controller = new AbortController();
			const request = new Request('http://cinephage.test/api/livetv/stream/lineup-1/channel', {
				signal: controller.signal
			});
			let settled = false;
			const { GET } = await import('./stream/[lineupId]/[...path]/+server');
			const responsePromise = Promise.resolve(
				GET({
					params: { lineupId: 'lineup-1', path: 'channel' },
					url: new URL(
						'http://cinephage.test/api/livetv/stream/lineup-1/channel?url=https%3A%2F%2Fprovider.test%2Flive%2Fchannel'
					),
					request
				} as Parameters<typeof GET>[0])
			).then(() => {
				settled = true;
			});
			await vi.waitFor(() => expect(fetchWithTimeoutMock).toHaveBeenCalled());
			controller.abort();
			await vi.advanceTimersByTimeAsync(0);
			expect(settled).toBe(true);
			await responsePromise;
		} finally {
			vi.useRealTimers();
		}
	});

	it('validates a refreshed URL before retrying after a 403', async () => {
		fetchWithTimeoutMock.mockResolvedValue(new Response(null, { status: 403 }));
		refreshStreamMock.mockResolvedValue({
			url: 'http://127.0.0.1:8080/private.ts',
			providerHeaders: {}
		});
		resolveAndValidateUrlMock.mockImplementation(async (value: string) =>
			value.includes('127.0.0.1') ? { safe: false, reason: 'private address' } : { safe: true }
		);

		const { GET } = await import('./stream/[lineupId]/[...path]/+server');
		const response = await GET({
			params: { lineupId: 'lineup-1', path: 'channel' },
			url: new URL(
				'http://cinephage.test/api/livetv/stream/lineup-1/channel?url=https%3A%2F%2Fprovider.test%2Flive%2Fchannel'
			),
			request: new Request('http://cinephage.test/api/livetv/stream/lineup-1/channel')
		} as Parameters<typeof GET>[0]);

		expect(response.status).toBe(403);
		expect(fetchWithTimeoutMock).toHaveBeenCalledTimes(1);
		expect(resolveAndValidateUrlMock).toHaveBeenCalledWith('http://127.0.0.1:8080/private.ts', {
			allowPrivateLan: false,
			pinnedFetch: true
		});
	});

	it('closes a terminal upstream error body before returning it', async () => {
		const cancelMock = vi.fn();
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new Uint8Array([1]));
			},
			cancel: cancelMock
		});
		fetchWithTimeoutMock.mockResolvedValue(new Response(body, { status: 503 }));

		const { GET } = await import('./stream/[lineupId]/[...path]/+server');
		const response = await GET({
			params: { lineupId: 'lineup-1', path: 'channel' },
			url: new URL(
				'http://cinephage.test/api/livetv/stream/lineup-1/channel?url=https%3A%2F%2Fprovider.test%2Flive%2Fchannel'
			),
			request: new Request('http://cinephage.test/api/livetv/stream/lineup-1/channel')
		} as Parameters<typeof GET>[0]);

		expect(response.status).toBe(503);
		expect(cancelMock).toHaveBeenCalled();
	});

	it('closes an oversized upstream body before returning 413', async () => {
		const cancelMock = vi.fn();
		const body = new ReadableStream<Uint8Array>({ cancel: cancelMock });
		fetchWithTimeoutMock.mockResolvedValue(
			new Response(body, {
				status: 200,
				headers: { 'Content-Length': String(50 * 1024 * 1024 + 1) }
			})
		);

		const { GET } = await import('./stream/[lineupId]/[...path]/+server');
		const response = await GET({
			params: { lineupId: 'lineup-1', path: 'channel' },
			url: new URL(
				'http://cinephage.test/api/livetv/stream/lineup-1/channel?url=https%3A%2F%2Fprovider.test%2Flive%2Fchannel'
			),
			request: new Request('http://cinephage.test/api/livetv/stream/lineup-1/channel')
		} as Parameters<typeof GET>[0]);

		expect(response.status).toBe(413);
		expect(cancelMock).toHaveBeenCalled();
	});

	it.each(['application/octet-stream', null])(
		'rewrites an HLS playlist with %s content type',
		async (contentType) => {
			const playlist = '#EXTM3U\n#EXTINF:6,Channel\nsegment.ts\n';
			fetchWithTimeoutMock.mockResolvedValue(
				new Response(playlist, {
					status: 200,
					headers: contentType ? { 'Content-Type': contentType } : undefined
				})
			);

			const { GET } = await import('./stream/[lineupId]/[...path]/+server');
			const response = await GET({
				params: { lineupId: 'lineup-1', path: 'channel' },
				url: new URL(
					'http://cinephage.test/api/livetv/stream/lineup-1/channel?url=https%3A%2F%2Fprovider.test%2Flive%2Fchannel'
				),
				request: new Request('http://cinephage.test/api/livetv/stream/lineup-1/channel')
			} as Parameters<typeof GET>[0]);

			expect(response.headers.get('Content-Type')).toBe('application/vnd.apple.mpegurl');
			expect(await response.text()).toContain('#EXTM3U');
		}
	);

	it('validates the source during HEAD and preserves upstream response metadata', async () => {
		fetchWithTimeoutMock.mockResolvedValue(
			new Response(null, {
				status: 200,
				headers: {
					'Content-Type': 'application/vnd.apple.mpegurl',
					'Content-Length': '128'
				}
			})
		);

		const { HEAD } = await import('./stream/[lineupId]/[...path]/+server');
		const sourceUrl = 'https://provider.test/live/channel';
		const response = await HEAD({
			params: { lineupId: 'lineup-1', path: 'channel' },
			url: new URL(
				`http://cinephage.test/api/livetv/stream/lineup-1/channel?url=${encodeURIComponent(sourceUrl)}`
			)
		} as Parameters<typeof HEAD>[0]);

		expect(response.status).toBe(200);
		expect(response.headers.get('Content-Type')).toBe('application/vnd.apple.mpegurl');
		expect(response.headers.get('Content-Length')).toBe('128');
		expect(resolveAndValidateUrlMock).toHaveBeenCalledWith(sourceUrl, {
			allowPrivateLan: false,
			pinnedFetch: true
		});
		expect(fetchWithTimeoutMock).toHaveBeenCalledWith(
			sourceUrl,
			expect.objectContaining({ method: 'HEAD' }),
			expect.any(Number)
		);
	});

	it('returns the upstream failure status during HEAD validation', async () => {
		fetchWithTimeoutMock.mockResolvedValue(new Response(null, { status: 503 }));

		const { HEAD } = await import('./stream/[lineupId]/[...path]/+server');
		const response = await HEAD({
			params: { lineupId: 'lineup-1', path: 'channel' },
			url: new URL(
				'http://cinephage.test/api/livetv/stream/lineup-1/channel?url=https%3A%2F%2Fprovider.test%2Flive%2Fchannel'
			)
		} as Parameters<typeof HEAD>[0]);

		expect(response.status).toBe(503);
	});

	it('rejects a private redirect during HEAD validation', async () => {
		const privateUrl = 'http://127.0.0.1:8080/private.ts';
		resolveAndValidateUrlMock.mockImplementation(async (url: string) =>
			url === privateUrl ? { safe: false, reason: 'private address' } : { safe: true }
		);
		fetchWithTimeoutMock.mockResolvedValue(
			new Response(null, {
				status: 302,
				headers: { Location: privateUrl }
			})
		);

		const { HEAD } = await import('./stream/[lineupId]/[...path]/+server');
		const response = await HEAD({
			params: { lineupId: 'lineup-1', path: 'channel' },
			url: new URL(
				'http://cinephage.test/api/livetv/stream/lineup-1/channel?url=https%3A%2F%2Fprovider.test%2Flive%2Fchannel'
			)
		} as Parameters<typeof HEAD>[0]);

		expect(response.status).toBe(403);
		expect(resolveAndValidateUrlMock).toHaveBeenCalledWith(privateUrl, {
			allowPrivateLan: false,
			pinnedFetch: true
		});
	});

	it('writes a nested playlist with addresses relative to itself', async () => {
		fetchWithTimeoutMock.mockResolvedValue(
			new Response('#EXTM3U\n#EXTINF:4,\nseg1.ts\n', {
				status: 200,
				headers: { 'Content-Type': 'application/vnd.apple.mpegurl' }
			})
		);
		const { GET } = await import('./stream/[lineupId]/[...path]/+server');
		const url = new URL(
			'http://tv.test/cinephage/api/livetv/stream/lineup-1/segment.m3u8?url=https%3A%2F%2Fprovider.test%2Fv%2Fa.m3u8&token=t'
		);
		const response = await GET({
			params: { lineupId: 'lineup-1', path: 'segment.m3u8' },
			url,
			request: new Request(url)
		} as Parameters<typeof GET>[0]);

		const segment = (await response.text()).split('\n')[2];
		const next = new URL(segment, url);
		expect(next.origin + next.pathname).toBe(
			'http://tv.test/cinephage/api/livetv/stream/lineup-1/segment.ts'
		);
		expect(next.searchParams.get('url')).toBe('https://provider.test/v/seg1.ts');
		expect(next.searchParams.get('token')).toBe('t');
	});

	it('fails safely when a sniffed HLS playlist exceeds the response limit', async () => {
		const oversizedPlaylist = '#EXTM3U\n' + 'x'.repeat(5 * 1024 * 1024 + 1);
		fetchWithTimeoutMock.mockResolvedValue(
			new Response(oversizedPlaylist, {
				status: 200,
				headers: { 'Content-Type': 'application/octet-stream' }
			})
		);

		const { GET } = await import('./stream/[lineupId]/[...path]/+server');
		const response = await GET({
			params: { lineupId: 'lineup-1', path: 'channel' },
			url: new URL(
				'http://cinephage.test/api/livetv/stream/lineup-1/channel?url=https%3A%2F%2Fprovider.test%2Flive%2Fchannel'
			),
			request: new Request('http://cinephage.test/api/livetv/stream/lineup-1/channel')
		} as Parameters<typeof GET>[0]);

		expect(response.status).toBe(502);
	});

	describe('what else a player asks for', () => {
		async function proxy(body: Uint8Array, contentType: string, pieceBytes = body.length) {
			let offset = 0;
			const stream = new ReadableStream<Uint8Array>({
				pull(controller) {
					if (offset >= body.length) return controller.close();
					controller.enqueue(body.slice(offset, (offset += pieceBytes)));
				}
			});
			fetchWithTimeoutMock.mockResolvedValue(
				new Response(stream, { headers: { 'Content-Type': contentType } })
			);
			const { GET } = await import('./stream/[lineupId]/[...path]/+server');
			const url = new URL(
				'http://cinephage.test/api/livetv/stream/lineup-1/segment.ts?url=https%3A%2F%2Fprovider.test%2Fr'
			);
			return GET({
				params: { lineupId: 'lineup-1', path: 'segment.ts' },
				url,
				request: new Request(url)
			} as Parameters<typeof GET>[0]);
		}

		/** Bytes that look like nothing, as cipher text does, and the same on every run. */
		function opaque(length: number): Uint8Array {
			const blocks: Buffer[] = [];
			for (let i = 0; i * 32 < length; i++) {
				blocks.push(createHash('sha256').update(`block ${i}`).digest());
			}
			return new Uint8Array(Buffer.concat(blocks).subarray(0, length));
		}

		const media = (head: number[] | string, length = 6000) => {
			const body = new Uint8Array(length).fill(0x2a);
			body.set(typeof head === 'string' ? new TextEncoder().encode(head) : head);
			return body;
		};

		// Long enough to meet the three sync bytes that the unwrapping of a
		// camouflaged segment looks for: cipher text does so by chance.
		const encrypted = opaque(9000);
		for (const at of [100, 288, 476]) encrypted[at] = 0x47;

		it.each([
			['a 16-byte AES-128 key', opaque(16), 'application/octet-stream', 'video/mp2t'],
			['a key announced as a playlist', opaque(16), 'application/vnd.apple.mpegurl', 'video/mp2t'],
			['an encrypted segment', encrypted, 'video/mp2t', 'video/mp2t'],
			['a packed audio segment', media('ID3\x04\0\0\0\0\0\0'), 'audio/aac', 'audio/aac'],
			['an fMP4 init segment', media('\0\0\0\x18ftypiso6', 700), 'video/mp4', 'video/mp4'],
			[
				'an fMP4 media segment',
				media('\0\0\0\x18stypmsdh'),
				'video/iso.segment',
				'video/iso.segment'
			],
			['a WebVTT segment', media('WEBVTT\n\n', 80), 'text/vtt', 'video/mp2t']
		])('passes %s on unchanged', async (_name, body, upstreamType, type) => {
			for (const pieceBytes of [body.length, 7]) {
				const response = await proxy(body, upstreamType, pieceBytes);

				expect(response.status).toBe(200);
				expect(response.headers.get('Content-Type')).toBe(type);
				expect(new Uint8Array(await response.arrayBuffer())).toEqual(body);
			}
		});

		const text = (value: string) => new TextEncoder().encode(value);

		it.each([
			['an empty body', '', 'video/mp2t'],
			['an HTML page', '<html>busy</html>', 'text/html'],
			['a JSON error', '{"error":1}', 'application/octet-stream']
		])('does not hand out %s as a segment', async (_name, body, upstreamType) => {
			const response = await proxy(text(body), upstreamType);

			await expect(response.arrayBuffer()).rejects.toThrow();
		});

		it.each([
			['nothing', ''],
			['a message', 'stream not ready'],
			['an error page', '<html>busy</html>']
		])('answers 502 when a playlist turns out to be %s', async (_name, body) => {
			const response = await proxy(text(body), 'application/vnd.apple.mpegurl');

			expect(response.status).toBe(502);
			expect(response.headers.get('Cache-Control')).toBeNull();
		});

		it.each([
			['a key', 'application/octet-stream', 'no-store'],
			['an error page', 'text/html', 'no-store'],
			['video', 'video/mp2t', 'public, max-age=60'],
			['audio', 'audio/aac', 'public, max-age=60']
		])('says whether %s may be kept', async (_name, upstreamType, cacheControl) => {
			const response = await proxy(opaque(16), upstreamType);

			expect(response.headers.get('Cache-Control')).toBe(cacheControl);
		});

		it.each([
			['application/octet-stream', 'no-store'],
			['text/html', 'no-store'],
			['video/mp2t', 'public, max-age=60'],
			['audio/aac', 'public, max-age=60']
		])('tells a HEAD about %s the same as a GET', async (upstreamType, cacheControl) => {
			fetchWithTimeoutMock.mockResolvedValue(
				new Response(null, { headers: { 'Content-Type': upstreamType } })
			);
			const { HEAD } = await import('./stream/[lineupId]/[...path]/+server');
			const url = new URL(
				'http://cinephage.test/api/livetv/stream/lineup-1/segment.ts?url=https%3A%2F%2Fprovider.test%2Fr'
			);
			const response = await HEAD({
				params: { lineupId: 'lineup-1', path: 'segment.ts' },
				url,
				request: new Request(url, { method: 'HEAD' })
			} as Parameters<typeof HEAD>[0]);

			expect(response.headers.get('Cache-Control')).toBe(cacheControl);
		});

		it('logs a body of no known format without its address', async () => {
			await (await proxy(opaque(16), 'application/octet-stream')).arrayBuffer();

			expect(debugMock).toHaveBeenCalledWith(
				{ lineupId: 'lineup-1', host: 'provider.test', byteLength: 16 },
				'[LiveTV Segment] Passed on a body of no known format'
			);
		});
	});
});
