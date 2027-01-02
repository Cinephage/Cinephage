/**
 * What the converter does while a live playlist pauses: keep polling the same
 * URL instead of abandoning the source after a few target durations.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const openLiveStreamMock = vi.hoisted(() => vi.fn());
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
vi.mock('./open-live-stream.js', () => ({
	openLiveStream: openLiveStreamMock,
	portalRefusesHls: () => false
}));
vi.mock('#lib/server/http/ssrf-protection.js', () => ({
	fetchWithTimeout: (url: string, init: RequestInit) => fetch(url, init),
	UnsafeUrlError: class extends Error {}
}));

import { createHlsToTsStream } from './HlsToTsConverter.js';

const PROVIDER = 'https://provider.example.com/live/index.m3u8';
const CDN = 'https://cdn.example.com';

function playlist(first: number, names: string[], targetDuration = 4): string {
	return (
		`#EXTM3U\n#EXT-X-TARGETDURATION:${targetDuration}\n#EXT-X-MEDIA-SEQUENCE:${first}\n` +
		names.map((name) => `#EXTINF:${targetDuration},\n${CDN}/${name}.ts\n`).join('')
	);
}

function tsPackets(): Uint8Array<ArrayBuffer> {
	const out = new Uint8Array(376);
	for (let packet = 0; packet < 2; packet++) {
		out[packet * 188] = 0x47;
		out.fill(0x10, packet * 188 + 1, (packet + 1) * 188);
	}
	return out;
}

let playlistText: string;
let requests: string[];

beforeEach(() => {
	vi.clearAllMocks();
	vi.useFakeTimers();
	requests = [];
	vi.stubGlobal(
		'fetch',
		vi.fn(async (url: string) => {
			requests.push(url);
			if (url === PROVIDER) return new Response(playlistText);
			if (url.startsWith(CDN)) return new Response(tsPackets());
			return new Response(null, { status: 404 });
		})
	);
	openLiveStreamMock.mockImplementation(
		(_id: string, _format: string, signal: AbortSignal) =>
			new Promise((_resolve, reject) => {
				signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
			})
	);
});

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

/** Starts a conversion fed by an initial playlist and reads everything it sends. */
function start(text: string) {
	playlistText = text;
	const controller = new AbortController();
	const reader = createHlsToTsStream({
		lineupItemId: 'lineup-1',
		signal: controller.signal,
		startSeconds: 60,
		initialPlaylist: {
			text,
			url: PROVIDER,
			finalUrl: PROVIDER,
			channelId: 'channel-1',
			providerType: 'cinephage-live',
			providerHeaders: {}
		}
	}).getReader();
	const output: Uint8Array[] = [];
	const reading = (async () => {
		try {
			for (;;) {
				const { done, value } = await reader.read();
				if (done) return;
				output.push(value);
			}
		} catch {
			// The viewer aborted.
		}
	})();
	return { controller, output, reading };
}

const stuckWarnings = () =>
	logger.warn.mock.calls.filter(
		([, message]) => message === '[HlsToTsConverter] The playlist got stuck, reopening'
	);

describe('HlsToTsConverter while the live playlist pauses', () => {
	it('keeps polling the same source through a pause and delivers the missed segments after it', async () => {
		const first = ['m100', 'm101', 'm102', 'm103', 'm104', 'm105', 'm106', 'm107', 'm108', 'm109'];
		const { controller, output, reading } = start(playlist(100, first));

		// The first 40 seconds of material is delivered from the initial playlist.
		await vi.advanceTimersByTimeAsync(10_000);
		expect(output.length).toBe(first.length);
		expect(openLiveStreamMock).not.toHaveBeenCalled();

		// The feed now sits still for more than three target durations (12 s),
		// which used to abandon the source; the same playlist URL is polled.
		await vi.advanceTimersByTimeAsync(15_000);
		expect(openLiveStreamMock).not.toHaveBeenCalled();
		expect(stuckWarnings()).toHaveLength(0);
		expect(requests.filter((url) => url === PROVIDER).length).toBeGreaterThan(2);

		// When the feed moves again, the missed segment is fetched as usual.
		playlistText = playlist(100, [...first, 'm110']);
		await vi.advanceTimersByTimeAsync(5_000);
		expect(requests).toContain(`${CDN}/m110.ts`);
		expect(output.length).toBe(first.length + 1);
		expect(openLiveStreamMock).not.toHaveBeenCalled();

		controller.abort();
		await reading;
	});

	it('reopens only after ten target durations without a new segment', async () => {
		const { controller, output, reading } = start(
			playlist(100, [
				'm100',
				'm101',
				'm102',
				'm103',
				'm104',
				'm105',
				'm106',
				'm107',
				'm108',
				'm109'
			])
		);

		await vi.advanceTimersByTimeAsync(20_000);
		expect(openLiveStreamMock).not.toHaveBeenCalled();

		await vi.advanceTimersByTimeAsync(40_000);
		expect(stuckWarnings()).toHaveLength(1);
		expect(openLiveStreamMock).toHaveBeenCalledTimes(1);
		expect(output.length).toBe(10);

		controller.abort();
		await reading;
	});
});
