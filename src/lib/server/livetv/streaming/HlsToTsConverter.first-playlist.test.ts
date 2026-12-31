/**
 * The playlist that a source answers with when the converter opens it. A source
 * may send its start and then nothing more.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHlsToTsStream } from './HlsToTsConverter.js';

const getStreamMock = vi.fn();
const fetchFromUrlMock = vi.fn();
const logger = vi.hoisted(() => ({
	debug: vi.fn(),
	info: vi.fn(),
	warn: vi.fn(),
	error: vi.fn()
}));

vi.mock('#lib/logging/index.js', () => ({ createChildLogger: () => logger }));

vi.mock('../lineup/ChannelLineupService.js', () => ({
	channelLineupService: { getBackupCount: async () => 1 }
}));

vi.mock('./StreamUrlCache.js', () => ({
	getStreamUrlCache: () => ({ getStream: getStreamMock, invalidate: vi.fn() })
}));

vi.mock('./LiveTvStreamService.js', () => ({
	getLiveTvStreamService: () => ({ fetchFromUrl: fetchFromUrlMock, keepSource: vi.fn() })
}));

vi.mock('#lib/server/http/ssrf-protection.js', () => ({
	fetchWithTimeout: (url: string, init: RequestInit) => fetch(url, init),
	UnsafeUrlError: class extends Error {}
}));

const LIMIT_MS = 300;

const playlist = (first: number, names: string[]) =>
	`#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXT-X-MEDIA-SEQUENCE:${first}\n` +
	names.map((name) => `#EXTINF:4,\nhttps://cdn.example.com/${name}.ts\n`).join('');

/** A list that stops in the middle of its second address */
const HALF_A_LIST = playlist(10, ['m10', 'm11']).slice(0, -5);

/**
 * A body that sends each part at its time and then, unless it is closed, nothing.
 */
function body(parts: [afterMs: number, text: string][], { close = false, type = '' } = {}) {
	const cancelled = vi.fn();
	const timers: ReturnType<typeof setTimeout>[] = [];
	const stream = new ReadableStream<Uint8Array>({
		start(controller) {
			for (const [index, [afterMs, text]] of parts.entries()) {
				const send = () => {
					controller.enqueue(new TextEncoder().encode(text));
					if (close && index === parts.length - 1) controller.close();
				};
				timers.push(setTimeout(send, afterMs));
			}
		},
		cancel() {
			timers.forEach(clearTimeout);
			cancelled();
		}
	});
	const headers: Record<string, string> = type ? { 'content-type': type } : {};
	return { response: new Response(stream, { headers }), cancelled };
}

/** Opens `backup` once the converter has given up `main`. */
function sources(
	main: () => Response,
	{ providerType = 'm3u', backup = () => new Response(playlist(20, ['b20'])) } = {}
) {
	getStreamMock.mockImplementation(
		async (_id: string, _format: string, failed: ReadonlySet<string>) => {
			const channelId = failed.has('main') ? 'backup' : 'main';
			const url = `https://provider.example.com/${channelId}`;
			return { url, type: 'hls', channelId, providerType, providerHeaders: {} };
		}
	);
	fetchFromUrlMock.mockImplementation(async (url: string) => ({
		response: url.endsWith('/main') ? main() : backup(),
		finalUrl: url
	}));
}

/**
 * Starts a conversion and notes the segments it fetches.
 *
 * @param answers - What other addresses answer
 */
function convert(answers: Record<string, () => Response> = {}) {
	const segments: string[] = [];
	vi.stubGlobal(
		'fetch',
		vi.fn(async (url: string) => {
			if (answers[url]) return answers[url]();
			// Asked again: a playlist that does not move on.
			if (url.startsWith('https://provider.example.com/')) return new Response(playlist(0, []));
			segments.push(url.replace('https://cdn.example.com/', ''));
			const packets = new Uint8Array(376);
			packets[0] = packets[188] = 0x47;
			return new Response(packets);
		})
	);
	const viewer = new AbortController();
	const reader = createHlsToTsStream({
		lineupItemId: 'lineup-1',
		segmentFetchTimeoutMs: LIMIT_MS,
		signal: viewer.signal
	}).getReader();
	return { segments, viewer, reader };
}

const cycleErrors = () =>
	logger.warn.mock.calls
		.filter(([, message]) => message === '[HlsToTsConverter] Playlist cycle error')
		.map(([context]) => (context as { error: string }).error);

describe('HlsToTsConverter, the first playlist of a source', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		vi.useFakeTimers();
		// The timer behind AbortSignal.timeout is out of reach of the fake ones.
		vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
			const controller = new AbortController();
			setTimeout(() => controller.abort(new DOMException('Timed out', 'TimeoutError')), ms);
			return controller.signal;
		});
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
	});

	it.each([
		['and is recognised by its first bytes', HALF_A_LIST, ''],
		['and is named a playlist', HALF_A_LIST, 'application/vnd.apple.mpegurl'],
		['before it can be told what it is', '#EXT', '']
	])('takes the backup when it stalls %s', async (_when, start, type) => {
		const stalled: ReturnType<typeof body>[] = [];
		sources(() => {
			stalled.push(body([[0, start]], { type }));
			return stalled.at(-1)!.response;
		});

		const { segments, viewer } = convert();
		await vi.advanceTimersByTimeAsync(5_000);
		viewer.abort();

		// Nothing of the half list was asked for, and its connections are closed.
		expect(segments).toEqual(['b20.ts']);
		expect(stalled).toHaveLength(2);
		for (const source of stalled) expect(source.cancelled).toHaveBeenCalled();
		expect(cycleErrors()).toEqual(['Timed out', 'Timed out']);
	});

	it('gives the first bytes and the rest one limit between them', async () => {
		const source = body([
			[0, '#EXT'],
			[LIMIT_MS - 100, 'M3U\n']
		]);
		sources(() => source.response);

		const { viewer } = convert();
		await vi.advanceTimersByTimeAsync(LIMIT_MS - 1);
		expect(source.cancelled).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		expect(source.cancelled).toHaveBeenCalled();
		viewer.abort();
	});

	it('takes a playlist that is slow and complete within the limit', async () => {
		const text = playlist(10, ['m10']);
		sources(
			() =>
				body(
					[
						[0, text.slice(0, 4)],
						[100, text.slice(4, 20)],
						[LIMIT_MS - 1, text.slice(20)]
					],
					{ close: true }
				).response
		);

		const { segments, viewer } = convert();
		await vi.advanceTimersByTimeAsync(1_000);
		viewer.abort();

		expect(segments).toEqual(['m10.ts']);
		expect(logger.warn).not.toHaveBeenCalled();
	});

	it('does not put the limit on a raw stream that follows', async () => {
		const packet = 'G'.padEnd(188, 'x');
		const source = body(
			[0, 1, 2, 3].map((at) => [at * LIMIT_MS, packet]),
			{ type: 'video/mp2t' }
		);
		sources(() => source.response);

		const { viewer, reader } = convert();
		await vi.advanceTimersByTimeAsync(4 * LIMIT_MS);

		expect(source.cancelled).not.toHaveBeenCalled();
		for (let at = 0; at < 4; at++) {
			expect((await reader.read()).value).toEqual(new TextEncoder().encode(packet));
		}
		expect(logger.warn).not.toHaveBeenCalled();
		viewer.abort();
	});

	it('gives the variant of a master playlist a limit of its own', async () => {
		const variant = 'https://edge.example.com/video.m3u8';
		const late = (text: string) => body([[LIMIT_MS - 50, text]], { close: true }).response;
		sources(() => late(`#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000\n${variant}\n`));

		const { segments, viewer } = convert({ [variant]: () => late(playlist(10, ['v1'])) });
		await vi.advanceTimersByTimeAsync(1_000);
		viewer.abort();

		expect(segments).toEqual(['v1.ts']);
		expect(logger.warn).not.toHaveBeenCalled();
	});

	it.each([
		['its first bytes', '#EXT'],
		['the rest', HALF_A_LIST]
	])('ends at once when the viewer leaves while waiting for %s', async (_what, start) => {
		const source = body([[0, start]]);
		sources(() => source.response);

		const { segments, viewer, reader } = convert();
		await vi.advanceTimersByTimeAsync(LIMIT_MS / 2);
		viewer.abort();
		await vi.advanceTimersByTimeAsync(0);

		expect(source.cancelled).toHaveBeenCalled();
		expect(logger.info).toHaveBeenCalledWith(
			expect.objectContaining({ cancelled: true }),
			'[HlsToTsConverter] Conversion loop ended'
		);
		await expect(reader.read()).resolves.toEqual({ done: true, value: undefined });
		expect(segments).toEqual([]);
		expect(getStreamMock).toHaveBeenCalledTimes(1);
		expect(logger.warn).not.toHaveBeenCalled();
	});

	// A portal's address works once, so each poll opens the source again.
	it('recovers when a source that is opened on every poll stalls later', async () => {
		let polls = 0;
		sources(
			() => {
				polls++;
				if (polls === 2) return body([[0, HALF_A_LIST]]).response;
				return new Response(playlist(10 + polls, [`s${polls}`]));
			},
			{ providerType: 'stalker' }
		);

		const { segments, viewer } = convert();
		await vi.advanceTimersByTimeAsync(6_000);
		viewer.abort();

		expect(segments.slice(0, 2)).toEqual(['s1.ts', 's3.ts']);
		expect(cycleErrors()).toEqual(['Timed out']);
	});
});
