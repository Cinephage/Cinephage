/** Channels whose sound comes apart from the pictures, from the playlists to the stream. */

import { createCipheriv } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	AAC_FRAME_TICKS,
	aacFrameNumbers,
	createAudioSegment,
	createPackedAudioSegment,
	createVideoSegment,
	readTransportStream,
	type PacketCounters
} from '../../../../test/fixtures/mpeg-ts.js';
import { ticksBetween } from './mpeg-ts';

const getStreamMock = vi.hoisted(() => vi.fn());
const validateUrlMock = vi.hoisted(() => vi.fn());
const fetchWithTimeoutMock = vi.hoisted(() => vi.fn());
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

vi.mock('#lib/logging/index.js', () => ({ createChildLogger: () => loggingMocks }));
vi.mock('../lineup/ChannelLineupService.js', () => ({
	channelLineupService: { getBackupCount: async () => 0 }
}));
vi.mock('./StreamUrlCache.js', () => ({
	getStreamUrlCache: () => ({ getStream: getStreamMock, invalidate: vi.fn() })
}));
vi.mock('./LiveTvStreamService.js', () => ({
	getLiveTvStreamService: () => ({
		fetchFromUrl: async (url: string) => ({ response: await fetch(url), finalUrl: url }),
		keepSource: vi.fn()
	})
}));
vi.mock('#lib/server/http/ssrf-protection.js', () => ({
	resolveAndValidateUrl: validateUrlMock,
	fetchWithTimeout: fetchWithTimeoutMock,
	UnsafeUrlError: MockUnsafeUrlError
}));

const { createHlsToTsStream } = await import('./HlsToTsConverter');

const TICKS = 90_000;
const VIDEO_SECONDS = 4;
/** Ten pictures a second are enough, and quicker to go through */
const PICTURE_TICKS = 9000;
const AUDIO_FRAMES = 200;
const AUDIO_SECONDS = (AUDIO_FRAMES * AAC_FRAME_TICKS) / TICKS;

interface ChannelOptions {
	/** Time stamp of the first picture and the first sound */
	clock?: number;
	/** The sound starts so many seconds after the pictures */
	audioLater?: number;
	/** It is published so many seconds after it could be */
	audioLag?: number;
	/** Seconds in each playlist */
	listed?: number;
	packed?: boolean;
	key?: Uint8Array;
	/** The first media sequence numbers */
	firstVideo?: number;
	firstAudio?: number;
	master?: string;
	/** Its address is good for one request, and names new ones for the playlists each time */
	portal?: boolean;
	/** What each request has to carry, asked for whenever the channel is opened */
	headers?: () => Record<string, string>;
}

const MASTER = [
	'#EXTM3U',
	'#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="sound",NAME="Other",LANGUAGE="en",URI="other.m3u8"',
	'#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="sound",NAME="Main",DEFAULT=YES,URI="sound.m3u8"',
	'#EXT-X-STREAM-INF:BANDWIDTH=900000,CODECS="avc1.64001f,mp4a.40.2",AUDIO="sound"',
	'low.m3u8',
	'#EXT-X-STREAM-INF:BANDWIDTH=5000000,CODECS="avc1.64001f,mp4a.40.2",AUDIO="sound"',
	'high.m3u8'
].join('\n');

/** A channel that has been on air for a minute when the test starts. */
class Channel {
	readonly startedAt = Date.now() - 60_000;
	readonly requests: string[] = [];
	/** The headers of the last request for each address */
	readonly headers = new Map<string, unknown>();
	private readonly counters: PacketCounters = new Map();
	/** Counters go on only when each segment is made once. */
	private readonly made = new Map<number, Uint8Array>();
	/** Answers that differ from what the channel would send */
	readonly answers = new Map<string, () => Response | Promise<Response>>();

	constructor(
		readonly host: string,
		readonly options: ChannelOptions = {}
	) {}

	get clock(): number {
		return this.options.clock ?? 10 * TICKS;
	}

	answer(url: URL): Response | Promise<Response> {
		this.requests.push(url.pathname.slice(1));
		const special = this.answers.get(url.pathname.slice(1));
		if (special) return special();
		const { listed = 24, audioLater = 0, audioLag = 0, packed = false } = this.options;
		const { firstVideo = 100, firstAudio = 7000 } = this.options;
		const onAir = (Date.now() - this.startedAt) / 1000;
		const [name, number] = url.pathname.split(/-|(?=\.ts)/);
		switch (name) {
			case '/':
				return new Response(
					(this.options.master ?? MASTER).replaceAll('m3u8', `m3u8?token=${this.requests.length}`)
				);
			case '/high.m3u8':
				return this.playlist('picture', VIDEO_SECONDS, listed, onAir, firstVideo);
			case '/sound.m3u8':
				return this.playlist(
					'sound',
					AUDIO_SECONDS,
					listed,
					onAir - audioLater - audioLag,
					firstAudio
				);
			case '/picture':
				return this.encrypted(this.video(Number(number) - firstVideo), Number(number));
			case '/sound': {
				const index = Number(number) - firstAudio;
				const time = this.clock + audioLater * TICKS + index * AUDIO_FRAMES * AAC_FRAME_TICKS;
				const segment = { time, first: index * AUDIO_FRAMES, frames: AUDIO_FRAMES };
				const create = packed ? createPackedAudioSegment : createAudioSegment;
				return this.encrypted(create(segment), Number(number));
			}
			case '/key':
				return new Response(this.options.key as Uint8Array<ArrayBuffer>);
			default:
				return new Response(null, { status: 404 });
		}
	}

	private playlist(name: string, seconds: number, listed: number, onAir: number, start: number) {
		const last = Math.floor(onAir / seconds);
		const first = Math.max(last - Math.floor(listed / seconds), 0);
		const lines = ['#EXTM3U', `#EXT-X-TARGETDURATION:${Math.round(seconds)}`];
		lines.push(`#EXT-X-MEDIA-SEQUENCE:${start + first}`);
		if (this.options.key) lines.push('#EXT-X-KEY:METHOD=AES-128,URI="key"');
		for (let index = first; index < last; index++) {
			lines.push(`#EXTINF:${seconds.toFixed(3)},`, `${name}-${start + index}.ts`);
		}
		return new Response(lines.join('\n'));
	}

	video(index: number): Uint8Array {
		const made =
			this.made.get(index) ??
			createVideoSegment({
				time: this.clock + index * VIDEO_SECONDS * TICKS,
				frames: (VIDEO_SECONDS * TICKS) / PICTURE_TICKS,
				frameTicks: PICTURE_TICKS,
				frameBytes: 100,
				counters: this.counters
			});
		this.made.set(index, made);
		return made;
	}

	private encrypted(data: Uint8Array, sequence: number): Response {
		const { key } = this.options;
		if (!key) return new Response(data as Uint8Array<ArrayBuffer>);
		const iv = Buffer.from(sequence.toString(16).padStart(32, '0'), 'hex');
		const cipher = createCipheriv('aes-128-cbc', key, iv);
		return new Response(new Uint8Array(Buffer.concat([cipher.update(data), cipher.final()])));
	}
}

/** Requests that have no answer yet */
const underWay = new Set<string>();
let controller: AbortController;

beforeEach(() => {
	vi.useFakeTimers();
	vi.clearAllMocks();
	underWay.clear();
	validateUrlMock.mockResolvedValue({ safe: true });
	fetchWithTimeoutMock.mockImplementation(
		async (url: string, options: RequestInit & { allowPrivateLan?: boolean } = {}) => {
			const { allowPrivateLan = false, ...init } = options;
			const safety = await validateUrlMock(url, { allowPrivateLan });
			if (!safety?.safe) throw new MockUnsafeUrlError(safety?.reason ?? 'URL rejected');
			if (init.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
			return fetch(url, init);
		}
	);
	controller = new AbortController();
});

afterEach(() => {
	controller.abort();
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

function onAir(...channels: Channel[]): void {
	getStreamMock.mockImplementation(async (_id: string, _format: string, failed: Set<string>) => {
		const channel = channels.find(({ host }) => !failed.has(host)) ?? channels[0];
		return {
			url: `https://${channel.host}/`,
			type: 'hls',
			channelId: channel.host,
			providerType: channel.options.portal ? 'stalker' : 'm3u',
			providerHeaders: channel.options.headers?.() ?? {},
			allowPrivateLan: false
		};
	});
	vi.stubGlobal('fetch', async (address: string, init?: RequestInit) => {
		const url = new URL(address);
		underWay.add(address);
		try {
			const channel = channels.find(({ host }) => host === url.host)!;
			channel.headers.set(url.pathname.slice(1), init?.headers);
			return await new Promise<Response>((resolve, reject) => {
				init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
				Promise.resolve(channel.answer(url)).then(resolve, reject);
			});
		} finally {
			underWay.delete(address);
		}
	});
}

function tune() {
	return createHlsToTsStream({ lineupItemId: 'lineup-1', signal: controller.signal }).getReader();
}

/** Reads for a while as a player does that takes everything at once. */
async function watch(seconds: number, reader = tune()): Promise<Uint8Array[]> {
	const output: Uint8Array[] = [];
	const reading = (async () => {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) return;
			output.push(value);
		}
	})().catch(() => {});
	await vi.advanceTimersByTimeAsync(seconds * 1000);
	controller.abort();
	await reading;
	return output;
}

/**
 * What a player finds: the numbers of the sound frames, and how far each piece of
 * sound is from the picture that follows it in the stream, in ticks.
 *
 * @param moved - What was added to all time stamps of the channel
 */
function measure(output: Uint8Array[], channel: Channel, audioLater = 0, moved = 0) {
	const { tables, units, clockPids } = readTransportStream(Buffer.concat(output));
	const pictures = units.filter(({ pid }) => pid === 0x100);
	const frames: number[] = [];
	const distances: number[] = [];
	let picturesBefore = 0;
	for (const { pid, presented, data } of units) {
		if (pid === 0x100) {
			picturesBefore++;
			continue;
		}
		const numbers = aacFrameNumbers(data);
		frames.push(...numbers);
		// The time stamp still is the one that the channel gave this very frame.
		const time = channel.clock + moved + audioLater * TICKS + numbers[0] * AAC_FRAME_TICKS;
		if (ticksBetween(time, presented) !== 0) throw new Error(`Frame ${numbers[0]} was moved`);
		const next = pictures.at(picturesBefore);
		if (next) distances.push(ticksBetween(presented, next.decoded));
	}
	return { tables, frames, distances, pictures, clockPids };
}

/** Cuts the output where another source begins, whose packets are counted from the start. */
function cutAtNewSource(output: Uint8Array[]): [Uint8Array[], Uint8Array[]] {
	const tableCounter = (segment: Uint8Array) => segment[3] & 0x0f;
	const at = output.findIndex(
		(segment, index) =>
			index > 0 && tableCounter(segment) !== (tableCounter(output[index - 1]) + 1) % 16
	);
	return [output.slice(0, at), output.slice(at)];
}

/** Measures what came after a change of the source: it has to go on where the first part ended. */
function measureNext(before: Uint8Array[], after: Uint8Array[], channel: Channel) {
	const { units } = readTransportStream(Buffer.concat(after));
	const sound = units.find(({ pid }) => pid !== 0x100)!;
	const time = channel.clock + aacFrameNumbers(sound.data)[0] * AAC_FRAME_TICKS;
	const part = measure(after, channel, 0, ticksBetween(time, sound.presented));

	const last = readTransportStream(Buffer.concat(before)).units;
	const steps = [true, false].map((isPicture) => {
		const isWanted = ({ pid }: { pid: number }) => (pid === 0x100) === isPicture;
		return ticksBetween(last.findLast(isWanted)!.decoded, units.find(isWanted)!.decoded);
	});
	expect(Math.min(...steps)).toBeGreaterThan(0);
	expect(Math.min(...steps)).toBeLessThanOrEqual(PICTURE_TICKS);
	return part;
}

/** Sound goes out right before the picture of its time, or soon after where segments end. */
function expectInStep({ distances }: { distances: number[] }) {
	expect(Math.min(...distances)).toBeGreaterThanOrEqual(0);
	expect(Math.max(...distances)).toBeLessThan(0.3 * TICKS);
}

const isWithoutGap = (frames: number[]) =>
	frames.every((frame, index) => index === 0 || frame === frames[index - 1] + 1);

describe('a channel with its sound in another playlist', () => {
	it.each([
		['a transport stream', { packed: false }],
		['packed audio', { packed: true }],
		['encrypted segments', { key: new Uint8Array(16).fill(0xa1) }],
		['encrypted packed audio', { packed: true, key: new Uint8Array(16).fill(0xa1) }]
	])('gets the sound from %s', async (_what, options) => {
		const channel = new Channel('main.test', options);
		onAir(channel);

		const output = await watch(30);
		const { tables, frames, clockPids } = measure(output, channel);
		expect(tables[0].streams).toMatchObject([
			{ type: 0x1b, pid: 0x100 },
			{ type: 0x0f, pid: 0x101 }
		]);
		expect(isWithoutGap(frames)).toBe(true);
		expect((frames.length * AAC_FRAME_TICKS) / TICKS).toBeGreaterThan(44);
		expect(clockPids).toEqual(new Set([0x100]));
		// The default rendition and the best variant
		expect(channel.requests).not.toContain('other.m3u8');
		expect(channel.requests).not.toContain('low.m3u8');
		expect(loggingMocks.warn).not.toHaveBeenCalled();
	});

	it('asks for the sound while the first picture is still on its way', async () => {
		const channel = new Channel('main.test');
		channel.answers.set('picture-110.ts', () => new Promise<Response>(() => {}));
		onAir(channel);
		tune();
		await vi.advanceTimersByTimeAsync(1_000);

		expect(channel.requests.at(-1)).toMatch(/^sound-/);
	});

	it.each([
		['the sound starts later', 2.02],
		['the sound starts earlier', -4.03]
	])('keeps both in step when %s', async (_what, audioLater) => {
		// Both lists hold all there is, so nothing older can be asked for.
		const channel = new Channel('main.test', { audioLater, listed: 3600 });
		vi.setSystemTime(channel.startedAt + 14_000);
		onAir(channel);

		const { frames, distances, pictures } = measure(await watch(60), channel, audioLater);
		const firstSound = audioLater + (frames[0] * AAC_FRAME_TICKS) / TICKS;
		const firstPicture = (pictures[0].presented - channel.clock) / TICKS;
		expect(firstPicture).toBe(0);
		if (audioLater > 0) expect(firstSound).toBeCloseTo(audioLater, 5);
		else expect(firstSound).toBeCloseTo(0, 0);
		expect(isWithoutGap(frames)).toBe(true);
		expectInStep({ distances });
	});

	it.each([
		['a transport stream', { packed: false, audioLag: 0 }],
		['packed audio that is published late', { packed: true, audioLag: 5 }]
	])('stays in step for ten minutes with %s', { timeout: 60_000 }, async (_what, options) => {
		// The clock starts again at 0 after half of them.
		const channel = new Channel('main.test', { ...options, clock: 2 ** 33 - 6 * 60 * TICKS });
		onAir(channel);

		const { frames, distances, pictures, tables } = measure(await watch(600), channel);
		const seconds = (pictures.length * PICTURE_TICKS) / TICKS;
		expect(seconds).toBeGreaterThan(600);
		expect(pictures[0].decoded).toBeGreaterThan(pictures.at(-1)!.decoded);
		expect(Math.abs((frames.length * AAC_FRAME_TICKS) / TICKS - seconds)).toBeLessThan(0.5);
		expect(isWithoutGap(frames)).toBe(true);
		// The last two minutes are like the first two.
		const [first, last] = [distances.slice(0, 1400), distances.slice(-1400)];
		expectInStep({ distances: first });
		expect(Math.max(...last)).toBe(Math.max(...first));
		expect(Math.min(...last)).toBe(Math.min(...first));
		expect(new Set(tables.map(({ version }) => version)).size).toBe(1);
		expect(loggingMocks.warn).not.toHaveBeenCalled();
	});

	it('keeps the picture going while the sound fails, and takes it up again', async () => {
		const channel = new Channel('main.test');
		onAir(channel);
		const failFrom = Date.now() + 40_000;
		const realAnswer = channel.answer.bind(channel);
		vi.spyOn(channel, 'answer').mockImplementation((url) => {
			const isDown = Date.now() >= failFrom && Date.now() < failFrom + 60_000;
			if (isDown && url.pathname.startsWith('/sound')) return new Response(null, { status: 503 });
			return realAnswer(url);
		});

		const { frames, pictures, tables } = measure(await watch(180), channel);
		// Every picture came, one after the other.
		const times = pictures.map(({ decoded }) => decoded);
		expect(times.every((time, at) => at === 0 || time - times[at - 1] === PICTURE_TICKS)).toBe(
			true
		);
		expect((pictures.length * PICTURE_TICKS) / TICKS).toBeGreaterThan(190);
		const gaps = frames.filter((frame, at) => at > 0 && frame !== frames[at - 1] + 1);
		expect(gaps).toHaveLength(1);
		const silence = pictures.length * PICTURE_TICKS - frames.length * AAC_FRAME_TICKS;
		expect(silence / TICKS).toBeGreaterThan(50);
		expect(silence / TICKS).toBeLessThan(75);
		expect(tables.every(({ streams }) => streams.length === 2)).toBe(true);
		expect(getStreamMock).toHaveBeenCalledTimes(1);
	});

	it('goes on with the sound of a backup source', async () => {
		const main = new Channel('main.test');
		const backup = new Channel('backup.test', {
			clock: 5000 * TICKS,
			firstVideo: 3,
			firstAudio: 6997
		});
		onAir(main, backup);
		const endsAt = Date.now() + 20_000;
		for (const name of ['', 'high.m3u8', 'sound.m3u8']) {
			const answer = () => new Response(null, { status: 502 });
			setTimeout(() => main.answers.set(name, answer), endsAt - Date.now());
		}
		getStreamMock.mockImplementation(async () => {
			const channel = Date.now() < endsAt ? main : backup;
			return {
				url: `https://${channel.host}/`,
				type: 'hls',
				channelId: channel.host,
				providerType: 'm3u',
				providerHeaders: {}
			};
		});

		const output = await watch(60);
		const [before, after] = cutAtNewSource(output);
		expect(before.length).toBeGreaterThan(5);
		for (const part of [measure(before, main), measureNext(before, after, backup)]) {
			expect(isWithoutGap(part.frames)).toBe(true);
			expectInStep(part);
			const seconds = (part.pictures.length * PICTURE_TICKS) / TICKS;
			expect((part.frames.length * AAC_FRAME_TICKS) / TICKS).toBeCloseTo(seconds, 0);
		}
		const lastOfMain = main.requests.length;
		expect(main.requests.slice(lastOfMain - 1)).toEqual(['high.m3u8']);
	});

	it('gets the sound from a portal whose addresses change with each request', async () => {
		const channel = new Channel('main.test', { portal: true });
		onAir(channel);

		const part = measure(await watch(120), channel);
		expect(getStreamMock.mock.calls.length).toBeGreaterThan(20);
		expect(isWithoutGap(part.frames)).toBe(true);
		expectInStep(part);
		const seconds = (part.pictures.length * PICTURE_TICKS) / TICKS;
		expect(seconds).toBeGreaterThan(130);
		expect((part.frames.length * AAC_FRAME_TICKS) / TICKS).toBeCloseTo(seconds, 0);
	});

	it('tells the sound of two advertisements with the same time stamps apart', async () => {
		const channel = new Channel('main.test');
		const counters: PacketCounters = new Map();
		const list = (name: string, seconds: number) => () =>
			new Response(
				[
					...['#EXTM3U', '#EXT-X-TARGETDURATION:4', '#EXT-X-DISCONTINUITY-SEQUENCE:7'],
					...[`#EXTINF:${seconds},`, `${name}-0.ts`, `#EXTINF:${seconds},`, `${name}-1.ts`],
					'#EXT-X-DISCONTINUITY',
					...[`#EXTINF:${seconds},`, `${name}-2.ts`, `#EXTINF:${seconds},`, `${name}-3.ts`],
					'#EXT-X-ENDLIST'
				].join('\n')
			);
		channel.answers.set('high.m3u8', list('picture', 4));
		channel.answers.set('sound.m3u8', list('sound', 4.032));
		for (const index of [0, 1, 2, 3]) {
			const at = index % 2;
			const picture = createVideoSegment({ time: at * 4 * TICKS, frames: 100, counters });
			const time = at * 189 * AAC_FRAME_TICKS;
			const sound = createAudioSegment({ time, first: index * 1000, frames: 189 });
			channel.answers.set(`picture-${index}.ts`, () => new Response(picture as BodyInit));
			channel.answers.set(`sound-${index}.ts`, () => new Response(sound as BodyInit));
		}
		onAir(channel);

		const output = await watch(1);
		const spoken = output.map((segment) => {
			const { units } = readTransportStream(segment);
			const numbers = units
				.filter(({ pid }) => pid !== 0x100)
				.flatMap(({ data }) => aacFrameNumbers(data));
			return [...new Set(numbers.map((number) => Math.floor(number / 1000)))];
		});
		expect(spoken).toEqual([[0], [0, 1], [2], [2, 3]]);
		// The second one goes on where the first ended.
		const { units } = readTransportStream(Buffer.concat(output));
		const times = units.filter(({ pid }) => pid === 0x100).map(({ decoded }) => decoded);
		expect(times.slice(1).every((time, at) => ticksBetween(times[at], time) === 3600)).toBe(true);
	});

	it.each([
		['later', []],
		['with a segment that cannot be had', ['picture-1.ts']]
	])(
		'leaves the rest of the sound behind when an unnumbered stretch begins %s',
		async (_what, missing) => {
			const last = missing.length + 1;
			const channel = new Channel('main.test');
			const counters: PacketCounters = new Map();
			const list = (name: string, seconds: number) => () =>
				new Response(
					[
						...['#EXTM3U', '#EXT-X-TARGETDURATION:4', `#EXTINF:${seconds},`, `${name}-0.ts`],
						'#EXT-X-DISCONTINUITY',
						...Array.from({ length: last }, (_, at) => `#EXTINF:${seconds},\n${name}-${at + 1}.ts`),
						'#EXT-X-ENDLIST'
					].join('\n')
				);
			channel.answers.set('high.m3u8', list('picture', 4));
			channel.answers.set('sound.m3u8', list('sound', 4.267));
			for (let index = 0; index <= last; index++) {
				// The sound of the first stretch is a little longer than its pictures.
				const time = (index === 0 ? 0 : 30 - 4 * (last - index)) * TICKS;
				if (missing.includes(`picture-${index}.ts`)) {
					channel.answers.set(`picture-${index}.ts`, () => new Response(null, { status: 404 }));
					continue;
				}
				const picture = createVideoSegment({ time, frames: 100, counters });
				const sound = createAudioSegment({ time, first: index * 1000, frames: 200 });
				channel.answers.set(`picture-${index}.ts`, () => new Response(picture as BodyInit));
				channel.answers.set(`sound-${index}.ts`, () => new Response(sound as BodyInit));
			}
			onAir(channel);

			const output = await watch(10);
			expect(output).toHaveLength(2);
			const { units } = readTransportStream(Buffer.concat(output));
			for (const isPicture of [true, false]) {
				const times = units
					.filter(({ pid }) => (pid === 0x100) === isPicture)
					.map(({ decoded }) => decoded);
				const steps = times.slice(1).map((time, at) => ticksBetween(times[at], time));
				expect(Math.min(...steps)).toBeGreaterThan(0);
				expect(Math.max(...steps)).toBeLessThan(TICKS / 4);
			}
		}
	);

	it.each([
		['its list', 'https://private.test/sound.m3u8', null],
		['its segments', 'sound.m3u8', 'https://private.test/sound'],
		['where its list leads', 'moved.m3u8', null]
	])('asks for no sound at a blocked address: %s', async (_what, uri, segments) => {
		const master = MASTER.replace('sound.m3u8', uri);
		const channel = new Channel('main.test', { master });
		const hidden = new Channel('private.test');
		const answer = channel.answer.bind(channel);
		vi.spyOn(channel, 'answer').mockImplementation((url) => {
			if (url.pathname === '/moved.m3u8') {
				const headers = { Location: 'https://private.test/sound.m3u8' };
				return new Response(null, { status: 302, headers });
			}
			if (url.pathname !== '/sound.m3u8' || !segments) return answer(url);
			const lines = Array.from({ length: 9 }, (_, at) => `#EXTINF:4,\n${segments}-${at}.ts`);
			return new Response(['#EXTM3U', '#EXT-X-TARGETDURATION:4', ...lines].join('\n'));
		});
		onAir(channel, hidden);
		validateUrlMock.mockImplementation(
			async (url: string, { allowPrivateLan }: { allowPrivateLan: boolean }) => ({
				safe: allowPrivateLan || new URL(url).host !== hidden.host,
				reason: 'private address'
			})
		);

		const output = await watch(20);
		expect(output.length).toBeGreaterThan(5);
		expect(output).toEqual(output.map((_, index) => channel.video(10 + index)));
		expect(hidden.requests).toEqual([]);
		expect(loggingMocks.warn.mock.calls.map(([{ error }]) => error)).toEqual([
			'HLS URL blocked: private address'
		]);
	});

	it('sends the headers of the source with every request for the sound', async () => {
		const headers = () => ({ Cookie: 'session=1' });
		const channel = new Channel('main.test', { headers, key: new Uint8Array(16).fill(0xa1) });
		onAir(channel);
		await watch(10);

		const forSound = [...channel.headers].filter(([name]) => /^(sound|key)/.test(name));
		expect(forSound.length).toBeGreaterThan(4);
		for (const [, sent] of forSound) expect(sent).toMatchObject({ Cookie: 'session=1' });
	});

	it('takes over new headers when the address of the sound stays the same', async () => {
		let opened = 0;
		const headers = () => ({ Cookie: `session=${++opened}` });
		const channel = new Channel('main.test', { headers, portal: true });
		channel.answers.set('', () => new Response(MASTER));
		onAir(channel);
		await watch(40);

		expect(opened).toBeGreaterThan(5);
		const { Cookie } = channel.headers.get('sound.m3u8') as { Cookie: string };
		expect(Number(Cookie.split('=')[1])).toBeGreaterThan(opened - 3);
	});

	it('leaves out a segment that is far too large for sound', async () => {
		const channel = new Channel('main.test');
		onAir(channel);
		const nothing = new Uint8Array(188 * 45_000).fill(0xff);
		for (let at = 0; at < nothing.length; at += 188) nothing.set([0x47, 0x1f, 0xff, 0x10], at);
		const large = Buffer.concat([
			createAudioSegment({ time: channel.clock + 12 * AUDIO_FRAMES * AAC_FRAME_TICKS }),
			nothing
		]);
		const answer = vi.fn(() => new Response(large));
		channel.answers.set('sound-7012.ts', answer);

		const { frames } = measure(await watch(30), channel);
		expect(answer).toHaveBeenCalled();
		const gaps = frames.filter((frame, at) => at > 0 && frame !== frames[at - 1] + 1);
		expect(gaps).toEqual([13 * AUDIO_FRAMES]);
		expect(frames).toContain(12 * AUDIO_FRAMES - 1);
	});

	it('does not touch protected sound and shows the picture alone', async () => {
		const channel = new Channel('main.test');
		const answer = channel.answer.bind(channel);
		vi.spyOn(channel, 'answer').mockImplementation((url) => {
			if (url.pathname !== '/sound.m3u8') return answer(url);
			channel.requests.push('sound.m3u8');
			return new Response(
				[
					...['#EXTM3U', '#EXT-X-TARGETDURATION:4', '#EXT-X-MEDIA-SEQUENCE:7000'],
					'#EXT-X-KEY:METHOD=SAMPLE-AES,URI="key"',
					...Array.from({ length: 20 }, (_, at) => `#EXTINF:4,\nsound-${7000 + at}.ts`)
				].join('\n')
			);
		});
		onAir(channel);

		const output = await watch(20);
		expect(output).toEqual(output.map((_, index) => channel.video(10 + index)));
		expect(channel.requests).not.toContain('key');
		expect(channel.requests.filter((name) => name.startsWith('sound-'))).toEqual([]);
		expect(loggingMocks.warn).toHaveBeenCalledTimes(1);
		expect(loggingMocks.warn.mock.calls[0][0]).toMatchObject({
			error: 'Protected content (SAMPLE-AES, key format identity) cannot be played'
		});
	});

	it.each([
		['both count from 0', 0],
		['the sound goes back by a few', 69_995]
	])('finds the sound again when the source starts anew and %s', async (_what, firstAudio) => {
		const channel = new Channel('main.test', { firstVideo: 90_000, firstAudio: 70_000 });
		const restarted = new Channel('main.test', {
			clock: 5000 * TICKS,
			firstVideo: 0,
			firstAudio
		});
		onAir(channel);
		setTimeout(() => onAir(restarted), 30_000);

		const [before, after] = cutAtNewSource(await watch(120));
		const parts = [measure(before, channel), measureNext(before, after, restarted)];
		const missing = parts.map(({ frames, distances, pictures }) => {
			expect(isWithoutGap(frames)).toBe(true);
			expectInStep({ distances });
			return (pictures.length * PICTURE_TICKS - frames.length * AAC_FRAME_TICKS) / TICKS;
		});
		// The source never sent the sound of its last picture segment.
		expect(missing[0]).toBeLessThan(5);
		expect(missing[1]).toBeLessThan(0.5);
		expect(after.length).toBeGreaterThan(15);
	});

	it('stops loading both for a paused player', async () => {
		const channel = new Channel('main.test');
		onAir(channel);
		// A picture as large as all that may wait
		const answer = channel.answer.bind(channel);
		vi.spyOn(channel, 'answer').mockImplementation((url) => {
			if (!url.pathname.startsWith('/picture')) return answer(url);
			const number = Number(url.pathname.split(/[-.]/)[1]) - 100;
			const padding = new Uint8Array(188 * 60_000).fill(0xff);
			for (let at = 0; at < padding.length; at += 188) padding.set([0x47, 0x1f, 0xff, 0x10], at);
			return new Response(Buffer.concat([channel.video(number), padding]));
		});
		const reader = tune();
		await vi.advanceTimersByTimeAsync(60_000);
		const requests = channel.requests.length;
		await vi.advanceTimersByTimeAsync(10 * 60_000);
		expect(channel.requests).toHaveLength(requests);
		expect(underWay.size).toBe(0);

		// It goes on where the channel is now, with the sound of that time.
		await reader.read();
		await reader.read();
		await reader.read();
		await vi.advanceTimersByTimeAsync(3_000);
		// The list of the sound starts a little after that of the pictures.
		await reader.read();
		const { value } = await reader.read();
		controller.abort();
		const { frames, pictures } = measure([value!], channel);
		expect(ticksBetween(channel.clock, pictures[0].decoded) / TICKS).toBeGreaterThan(600);
		expect((frames.length * AAC_FRAME_TICKS) / TICKS).toBeCloseTo(VIDEO_SECONDS, 0);
	});
});

describe('channels that need nothing put in', () => {
	const inVariant = MASTER.replace(',URI="sound.m3u8"', '');
	const withoutGroup = MASTER.replaceAll(',AUDIO="sound"', '');

	it.each([
		['the sound is in the variant', inVariant],
		['the variant names no group', withoutGroup]
	])('sends the same bytes with the same requests when %s', async (_what, master) => {
		const channel = new Channel('main.test', { master });
		onAir(channel);

		const output = await watch(20);
		const first = (60 - 20) / VIDEO_SECONDS;
		expect(output.length).toBeGreaterThan(8);
		expect(output).toEqual(output.map((_, index) => channel.video(first + index)));
		expect(channel.requests.filter((name) => name.startsWith('sound'))).toEqual([]);
	});
});

describe('what is left behind', () => {
	const hang = () => new Promise<Response>(() => {});

	/** Everything that could still run: requests, timers, and processes. */
	async function leftovers() {
		await vi.advanceTimersByTimeAsync(0);
		const requests = [...underWay];
		const processes = process.getActiveResourcesInfo().filter((name) => name === 'ProcessWrap');
		return { requests, timers: vi.getTimerCount(), processes };
	}
	const nothing = { requests: [], timers: 0, processes: [] };

	it.each([
		['the list of the sound', 'sound.m3u8'],
		['a segment of the sound', 'sound-7013.ts']
	])('is nothing after an abort while %s is loading', async (_what, name) => {
		const channel = new Channel('main.test');
		channel.answers.set(name, hang);
		onAir(channel);
		tune();
		await vi.advanceTimersByTimeAsync(2_000);
		expect([...underWay].join()).toContain(name.replace(/-.*/, ''));

		controller.abort();
		await expect(leftovers()).resolves.toEqual(nothing);
	});

	it('is nothing after the player leaves', async () => {
		const channel = new Channel('main.test');
		onAir(channel);
		const reader = tune();
		await vi.advanceTimersByTimeAsync(9_000);
		await reader.read();

		await reader.cancel();
		await expect(leftovers()).resolves.toEqual(nothing);
		const requests = channel.requests.length;
		await vi.advanceTimersByTimeAsync(60_000);
		expect(channel.requests).toHaveLength(requests);
	});

	it('is nothing after the stream fails for good', async () => {
		const channel = new Channel('main.test');
		onAir(channel);
		const reader = tune();
		await vi.advanceTimersByTimeAsync(9_000);
		channel.answers.set('sound.m3u8', hang);
		await vi.advanceTimersByTimeAsync(5_000);
		channel.answers.set('high.m3u8', () => new Response(null, { status: 502 }));
		channel.answers.set('', () => new Response('<html>gone</html>'));

		const reading = (async () => {
			while (!(await reader.read()).done);
		})();
		const failed = expect(reading).rejects.toThrow('HLS-to-TS conversion failed');
		await vi.advanceTimersByTimeAsync(120_000);
		await failed;
		await expect(leftovers()).resolves.toEqual(nothing);
	});
});
