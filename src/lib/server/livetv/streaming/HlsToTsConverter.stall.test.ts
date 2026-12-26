/**
 * Tests what happens when a source stalls after its headers. The helper that
 * fetches is the real one here: whether a body still ends is decided there.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { openStream } = vi.hoisted(() => ({ openStream: vi.fn() }));

vi.mock('./open-live-stream.js', () => ({
	openLiveStream: openStream,
	portalRefusesHls: () => false
}));

import { fetchWithTimeout } from '#lib/server/http/ssrf-protection.js';
import { createHlsToTsStream, fetchClearSegment, fetchSegment } from './HlsToTsConverter';

// A literal address needs no DNS answer.
const BASE = 'http://93.184.216.34/live';
const PACKETS = new Uint8Array(3 * 188).fill(0x47);
const TIMEOUT_MS = 60;
/** Far above the timeout, far below what fetch itself allows a silent body. */
const SOON_MS = 2_000;

/** What the source sends for each path; the body stays open unless it says `end`. */
let bodies: Record<string, { data: Uint8Array | string; end?: boolean }>;
let cancelled: string[];
let requests: string[];
/** The address that the source is opened on. */
let opened: string;

/** Like fetch: the signal of a request also ends its body. */
async function fakeFetch(url: string, init?: RequestInit): Promise<Response> {
	const path = url.slice(BASE.length);
	const { data, end } = bodies[path];
	requests.push(path);
	const body = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(typeof data === 'string' ? new TextEncoder().encode(data) : data);
			if (end) return controller.close();
			init?.signal?.addEventListener('abort', () => {
				cancelled.push(path);
				controller.error(init.signal?.reason);
			});
		},
		cancel: () => void cancelled.push(path)
	});
	return new Response(body, {
		headers: { 'content-type': path.endsWith('.m3u8') ? 'application/x-mpegurl' : 'video/mp2t' }
	});
}

const soon = <T>(promise: Promise<T>) =>
	Promise.race([
		promise,
		new Promise<string>((resolve) => setTimeout(() => resolve('still waiting'), SOON_MS))
	]);

const failure = (promise: Promise<unknown>) =>
	soon(
		promise.then(
			() => 'no error',
			(error: Error) => `${error.name}: ${error.message}`
		)
	);

beforeEach(() => {
	bodies = {};
	cancelled = [];
	requests = [];
	opened = '/live.m3u8';
	vi.stubGlobal('fetch', vi.fn(fakeFetch));
	openStream.mockReset();
	openStream.mockImplementation(async (_id: string, _format: string, signal: AbortSignal) => ({
		response: await fetchWithTimeout(BASE + opened, { signal }),
		finalUrl: BASE + opened,
		resolved: { url: BASE + opened, channelId: 'channel', providerType: 'm3u' }
	}));
});

afterEach(() => vi.unstubAllGlobals());

describe('a segment that stalls after its headers', () => {
	it('ends at the timeout', async () => {
		bodies['/1.ts'] = { data: PACKETS };

		expect(await failure(fetchSegment(`${BASE}/1.ts`, {}, TIMEOUT_MS))).toMatch(/^AbortError: /);
		expect(cancelled).toEqual(['/1.ts']);
	});

	it('ends when the viewer leaves', async () => {
		bodies['/1.ts'] = { data: PACKETS };
		const viewer = new AbortController();
		const pending = failure(fetchSegment(`${BASE}/1.ts`, {}, 60_000, viewer.signal));
		await vi.waitFor(() => expect(requests).toEqual(['/1.ts']));
		viewer.abort();

		expect(await pending).toMatch(/^AbortError: /);
		expect(cancelled).toEqual(['/1.ts']);
	});

	it('is read as before when it does not stall', async () => {
		bodies['/1.ts'] = { data: PACKETS, end: true };

		expect(await fetchSegment(`${BASE}/1.ts`, {}, TIMEOUT_MS)).toEqual(PACKETS);
		expect(cancelled).toEqual([]);
	});
});

describe('a key that stalls after its headers', () => {
	const segment = {
		url: `${BASE}/1.ts`,
		encryption: { uri: `${BASE}/key`, iv: new Uint8Array(16) }
	} as unknown as Parameters<typeof fetchClearSegment>[0];

	it('is reported as a key that failed', async () => {
		bodies['/key'] = { data: new Uint8Array(8) };

		expect(await failure(fetchClearSegment(segment, new Map(), { timeoutMs: TIMEOUT_MS }))).toMatch(
			/^SegmentKeyError: /
		);
		expect(requests).toEqual(['/key']);
	});

	it('is no failed key when the viewer leaves', async () => {
		bodies['/key'] = { data: new Uint8Array(8) };
		const viewer = new AbortController();
		const pending = failure(
			fetchClearSegment(segment, new Map(), { timeoutMs: 60_000, signal: viewer.signal })
		);
		await vi.waitFor(() => expect(requests).toEqual(['/key']));
		viewer.abort();

		expect(await pending).toMatch(/^AbortError: /);
	});
});

describe('a conversion', () => {
	const MASTER = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nvariant.m3u8\n';
	const MEDIA =
		'#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\n1.ts\n#EXTINF:4,\n2.ts\n#EXTINF:4,\n3.ts\n';

	it('goes on with the next segment when one stalls', async () => {
		bodies['/live.m3u8'] = { data: MEDIA, end: true };
		bodies['/1.ts'] = { data: PACKETS };
		bodies['/2.ts'] = { data: PACKETS, end: true };
		bodies['/3.ts'] = { data: PACKETS, end: true };
		const reader = createHlsToTsStream({
			lineupItemId: 'item',
			segmentFetchTimeoutMs: TIMEOUT_MS
		}).getReader();

		const first = await soon(reader.read());
		await reader.cancel();

		expect(first).toMatchObject({ done: false });
		expect(requests.slice(0, 3)).toEqual(['/live.m3u8', '/1.ts', '/2.ts']);
	});

	it('counts a variant playlist that stalls as an error of the source', async () => {
		bodies['/live.m3u8'] = { data: MASTER, end: true };
		bodies['/variant.m3u8'] = { data: '#EXTM3U\n' };
		const reader = createHlsToTsStream({
			lineupItemId: 'item',
			segmentFetchTimeoutMs: TIMEOUT_MS,
			maxConsecutiveErrors: 1
		}).getReader();

		expect(await failure(reader.read())).toContain('Too many consecutive errors (1)');
		expect(cancelled).toEqual(['/variant.m3u8']);
	});

	it('lets go of a silent TS stream when the viewer leaves', async () => {
		opened = '/live.ts';
		bodies['/live.ts'] = { data: PACKETS };
		const viewer = new AbortController();
		const reader = createHlsToTsStream({
			lineupItemId: 'item',
			signal: viewer.signal
		}).getReader();
		await reader.read();
		viewer.abort();

		await vi.waitFor(() => expect(cancelled).toEqual(['/live.ts']));
	});
});
