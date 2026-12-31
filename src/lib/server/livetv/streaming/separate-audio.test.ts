import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	AAC_FRAME_TICKS,
	aacFrameNumbers,
	createAudioSegment,
	createVideoSegment,
	readTransportStream,
	type PacketCounters
} from '../../../../test/fixtures/mpeg-ts.js';
import { concatBytes } from './mpeg-ts';

const loggingMocks = vi.hoisted(() => ({
	debug: vi.fn(),
	info: vi.fn(),
	warn: vi.fn(),
	error: vi.fn()
}));
vi.mock('#lib/logging/index.js', () => ({ createChildLogger: () => loggingMocks }));

const { findAudioPlaylist, SeparateAudio } = await import('./separate-audio');

describe('findAudioPlaylist', () => {
	const media = (name: string, more: string, group = 'aac') =>
		`#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="${group}",NAME="${name}",${more},URI="${name}.m3u8"`;
	const other = media('other', 'DEFAULT=YES', 'ac3');
	const subtitles = '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="aac",DEFAULT=YES,URI="text.m3u8"';

	it.each([
		['the default one', ['AUTOSELECT=YES', 'AUTOSELECT=YES,DEFAULT=YES', 'DEFAULT=NO'], 'b.m3u8'],
		['one to be chosen', ['DEFAULT=NO', 'AUTOSELECT=NO', 'DEFAULT=NO,AUTOSELECT=YES'], 'c.m3u8'],
		['the first', ['DEFAULT=NO', 'AUTOSELECT=NO', 'LANGUAGE="de"'], 'a.m3u8']
	])('takes %s of the group', (_what, attributes, expected) => {
		const lines = attributes.map((more, index) => media('abc'[index], more));
		const master = ['#EXTM3U', other, subtitles, ...lines].join('\r\n');

		expect(findAudioPlaylist(master, 'aac')).toBe(expected);
	});

	it('finds none when the sound is in the variant, or the group is not there', () => {
		const inVariant = '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aac",NAME="a",DEFAULT=YES';

		expect(findAudioPlaylist([inVariant, media('b', 'AUTOSELECT=YES')].join('\n'), 'aac')).toBe(
			null
		);
		expect(findAudioPlaylist(other, 'aac')).toBe(null);
	});
});

describe('SeparateAudio', () => {
	/** Four seconds of picture, and a little more of sound */
	const VIDEO_SECONDS = 4;
	const AUDIO_FRAMES = 200;
	const AUDIO_SECONDS = (AUDIO_FRAMES * AAC_FRAME_TICKS) / 90_000;
	const FIRST_TIME = 900_000;

	let controller: AbortController;
	let videoCounters: PacketCounters;

	beforeEach(() => {
		vi.useFakeTimers();
		vi.clearAllMocks();
		controller = new AbortController();
		videoCounters = new Map();
	});

	afterEach(() => {
		controller.abort();
		expect(vi.getTimerCount()).toBe(0);
		vi.useRealTimers();
	});

	const video = (index: number, more = {}) =>
		createVideoSegment({
			time: FIRST_TIME + index * VIDEO_SECONDS * 90_000,
			frames: VIDEO_SECONDS * 25,
			counters: videoCounters,
			...more
		});
	const audio = (index: number) =>
		createAudioSegment({
			time: FIRST_TIME + index * AUDIO_FRAMES * AAC_FRAME_TICKS,
			first: index * AUDIO_FRAMES,
			frames: AUDIO_FRAMES
		});

	/** A source that lists what `listed` says and notes what is asked for. */
	function source(listed: () => number[], answer: (index: number) => Uint8Array = audio) {
		const asked: number[] = [];
		const readPlaylist = vi.fn(async () => ({
			segments: listed().map((sequence) => ({ sequence, duration: AUDIO_SECONDS })),
			targetDuration: 4,
			ended: false
		}));
		const readSegment = vi.fn(async ({ sequence }: { sequence: number }) => {
			asked.push(sequence);
			return answer(sequence);
		});
		return { readPlaylist, readSegment, asked };
	}

	const range = (first: number, last: number) =>
		Array.from({ length: Math.max(last - first + 1, 0) }, (_, index) => first + index);

	/** The sound in some segments: its frames, and how many seconds have none. */
	function soundIn(segments: Uint8Array[]) {
		const { tables, units } = readTransportStream(concatBytes(segments));
		const audioPid = tables.at(-1)?.streams.find(({ type }) => type === 0x0f)?.pid;
		const frames = units
			.filter(({ pid }) => pid === audioPid)
			.flatMap(({ presented, data }) => {
				const numbers = aacFrameNumbers(data);
				expect(presented).toBe(FIRST_TIME + numbers[0] * AAC_FRAME_TICKS);
				return numbers;
			});
		return { frames, tables };
	}

	const secondsOf = (frame: number) => (frame * AAC_FRAME_TICKS) / 90_000;

	it('puts all the sound between the pictures it belongs to', async () => {
		const sound = new SeparateAudio(
			'lineup-1',
			source(() => range(0, 9)),
			controller.signal
		);
		const output: Uint8Array[] = [];
		for (const index of range(0, 7)) {
			output.push(await sound.addTo(video(index), { secondsToEnd: 40 - index * 4 }));
		}

		const { frames, tables } = soundIn(output);
		expect(frames).toEqual(range(0, frames.length - 1));
		expect(secondsOf(frames.length)).toBeCloseTo(8 * VIDEO_SECONDS, 0);
		expect(tables).toHaveLength(8);
		expect(new Set(tables.map(({ version }) => version)).size).toBe(1);
		expect(tables[0]).toMatchObject({
			pcrPid: 0x100,
			streams: [
				{ type: 0x1b, pid: 0x100 },
				{ type: 0x0f, pid: 0x101 }
			]
		});
	});

	it('changes nothing about the pictures, not a byte', async () => {
		const segment = video(0, { otherStreams: [{ type: 0x15, pid: 0x101 }] });
		const sound = new SeparateAudio(
			'lineup-1',
			source(() => range(0, 3)),
			controller.signal
		);
		const output = await sound.addTo(segment, { secondsToEnd: 16 });

		const packets = (data: Uint8Array, skipped: number[]) =>
			Array.from({ length: data.length / 188 }, (_, index) =>
				Buffer.from(data.subarray(index * 188, index * 188 + 188))
			).filter((packet) => !skipped.includes(packet.readUInt16BE(1) & 0x1fff));
		// 0x1000 is the table that names the sound, 0x102 the sound
		expect(packets(output, [0x1000, 0x102])).toEqual(packets(segment, [0x1000]));
		expect(output.length).toBeGreaterThan(segment.length);
	});

	it('starts to load while the picture is on its way', async () => {
		const audioSource = source(() => range(0, 9));
		const sound = new SeparateAudio('lineup-1', audioSource, controller.signal);
		sound.prepare({ secondsToEnd: 5 * AUDIO_SECONDS });
		await vi.advanceTimersByTimeAsync(0);

		expect(audioSource.asked).toEqual([5]);
	});

	it('goes back in the playlist when that starts before the pictures', async () => {
		// The list of the sound goes on for longer than that of the pictures.
		const audioSource = source(() => range(0, 9));
		const sound = new SeparateAudio('lineup-1', audioSource, controller.signal);
		const output = await sound.addTo(video(2), { secondsToEnd: 5 });

		expect(audioSource.asked).toEqual([9, 8, 7, 6, 5, 4, 3, 2, 1]);
		const { frames } = soundIn([output]);
		// Decoding begins two pictures before the eighth second.
		expect(secondsOf(frames[0])).toBeCloseTo(7.94, 2);
		expect(secondsOf(frames[frames.length - 1])).toBeCloseTo(12, 0);
	});

	it('sends the first pictures at once when the sound starts seconds later', async () => {
		const sound = new SeparateAudio(
			'lineup-1',
			source(() => range(2, 9)),
			controller.signal
		);
		const startedAt = Date.now();
		const output: Uint8Array[] = [];
		for (const index of range(1, 4)) {
			output.push(await sound.addTo(video(index), { secondsToEnd: 40 }));
		}

		expect(Date.now()).toBe(startedAt);
		const { frames, tables } = soundIn(output);
		expect(frames[0]).toBe(2 * AUDIO_FRAMES);
		expect(frames).toEqual(range(frames[0], frames[frames.length - 1]));
		// Whoever looks at the start of the stream has to find the sound there.
		expect(tables[0].streams).toHaveLength(2);
	});

	it('asks for nothing older when the sound begins with the first picture', async () => {
		const audioSource = source(() => range(10, 19));
		const sound = new SeparateAudio('lineup-1', audioSource, controller.signal);
		// Both begin at the 64th second.
		const output = await sound.addTo(video(16), { secondsToEnd: 5 * AUDIO_SECONDS });

		expect(audioSource.asked).toEqual([15]);
		expect(soundIn([output]).frames[0]).toBe(15 * AUDIO_FRAMES);
	});

	it('goes back no further than to sound that is over', async () => {
		const audioSource = source(
			() => range(0, 29),
			// Nothing for a minute before the 20th
			(index) => audio(index < 20 ? index - 15 : index)
		);
		const sound = new SeparateAudio('lineup-1', audioSource, controller.signal);
		await sound.addTo(video(20), { secondsToEnd: 9 * AUDIO_SECONDS });

		expect(audioSource.asked).toEqual([21, 20, 19]);
	});

	it.each([
		['a little', 6, 0],
		// More than the first segment waits: the picture begins alone.
		['much', 11, 1]
	])('waits for sound that is published %s later', async (_what, lag, gaps) => {
		const startedAt = Date.now();
		const seconds = () => (Date.now() - startedAt) / 1000;
		const newest = () => Math.floor((seconds() - lag) / AUDIO_SECONDS) - 1;
		const sound = new SeparateAudio(
			'lineup-1',
			source(() => range(0, newest())),
			controller.signal
		);
		const output: Uint8Array[] = [];
		const sentAt: number[] = [];
		const run = (async () => {
			for (const index of range(3, 32)) {
				const wait = (index + 1) * VIDEO_SECONDS - seconds();
				await new Promise((resolve) => setTimeout(resolve, Math.max(wait * 1000, 0)));
				sound.prepare({ secondsToEnd: 4 });
				await new Promise((resolve) => setTimeout(resolve, 200));
				output.push(await sound.addTo(video(index), { secondsToEnd: 4 }));
				sentAt.push(seconds());
			}
		})();
		await vi.advanceTimersByTimeAsync(180_000);
		await run;

		const { frames } = soundIn(output);
		expect(frames.filter((frame, at) => at > 0 && frame !== frames[at - 1] + 1)).toHaveLength(gaps);
		const lost = frames[frames.length - 1] - frames[0] + 1 - frames.length;
		expect(secondsOf(lost)).toBeLessThan(gaps * 16 + 0.1);
		expect(secondsOf(frames[frames.length - 1])).toBeGreaterThan(33 * VIDEO_SECONDS - 0.5);
		// The stream runs that much later, and not more and more.
		const waits = sentAt.map((at, index) => at - (index + 4) * VIDEO_SECONDS);
		expect(Math.max(...waits)).toBeLessThan(lag + 2 * AUDIO_SECONDS);
		expect(loggingMocks.warn).toHaveBeenCalledTimes(gaps);
		expect(loggingMocks.info).toHaveBeenCalledTimes(gaps);
	});

	it('goes on without the sound when it stands still, and with it when it is back', async () => {
		const startedAt = Date.now();
		const seconds = () => (Date.now() - startedAt) / 1000;
		// Nothing new from the 20th to the 60th second
		const newest = () => {
			const now = seconds() < 20 ? seconds() : seconds() < 60 ? 20 : seconds();
			return Math.floor(now / AUDIO_SECONDS) - 1;
		};
		const sound = new SeparateAudio(
			'lineup-1',
			source(() => range(Math.max(newest() - 5, 0), newest())),
			controller.signal
		);
		const output: Uint8Array[] = [];
		const sentAt: number[] = [];
		const run = (async () => {
			for (const index of range(0, 24)) {
				const publishedAt = startedAt + (index + 1) * VIDEO_SECONDS * 1000;
				await new Promise((resolve) => setTimeout(resolve, Math.max(publishedAt - Date.now(), 0)));
				output.push(await sound.addTo(video(index), { secondsToEnd: 4 }));
				sentAt.push(seconds());
			}
		})();
		await vi.advanceTimersByTimeAsync(110_000);
		await run;

		const { frames, tables } = soundIn(output);
		const gaps = frames.filter((frame, index) => index > 0 && frame !== frames[index - 1] + 1);
		expect(gaps).toHaveLength(1);
		expect(secondsOf(gaps[0])).toBeLessThan(64);
		expect(secondsOf(frames[frames.length - 1])).toBeGreaterThan(98);
		// The picture stopped once, and not for long.
		const waits = sentAt.map((at, index) => at - (index + 1) * VIDEO_SECONDS);
		expect(Math.max(...waits.slice(0, 12))).toBeLessThan(7);
		expect(waits.slice(8, 14)).toEqual([0, 0, 0, 0, 0, 0]);
		// Players that looked for the streams once do not lose sight of the sound.
		expect(tables.every(({ streams }) => streams.length === 2)).toBe(true);
		expect(loggingMocks.warn).toHaveBeenCalledTimes(1);
		expect(loggingMocks.info).toHaveBeenCalledTimes(1);
	});

	it('passes the pictures on as they are when the sound was never there', async () => {
		const failing = {
			readPlaylist: vi.fn(async () =>
				Promise.reject(new Error('Media playlist fetch failed: 404'))
			),
			readSegment: vi.fn()
		};
		const sound = new SeparateAudio('lineup-1', failing, controller.signal);
		const startedAt = Date.now();
		const output: Uint8Array[] = [];
		const run = (async () => {
			for (const index of range(0, 9)) {
				output.push(await sound.addTo(video(index), { secondsToEnd: 4 }));
			}
			return Date.now() - startedAt;
		})();
		await vi.advanceTimersByTimeAsync(20_000);

		await expect(run).resolves.toBeLessThanOrEqual(3_000);
		videoCounters = new Map();
		expect(output).toEqual(range(0, 9).map((index) => video(index)));
		expect(loggingMocks.warn).toHaveBeenCalledTimes(1);
		expect(loggingMocks.warn.mock.calls[0][0]).toMatchObject({
			error: 'Media playlist fetch failed: 404'
		});
	});

	it('announces sound that comes only later with a new version of the tables', async () => {
		let listed: number[] = [];
		const sound = new SeparateAudio(
			'lineup-1',
			source(() => listed),
			controller.signal
		);
		const output: Uint8Array[] = [];
		const run = (async () => {
			for (const index of range(0, 9)) {
				if (index === 3) listed = range(0, 20);
				output.push(await sound.addTo(video(index), { secondsToEnd: 60 }));
				await new Promise((resolve) => setTimeout(resolve, 4_000));
			}
		})();
		await vi.advanceTimersByTimeAsync(60_000);
		await run;

		const { tables } = readTransportStream(concatBytes(output));
		const withSound = tables.filter(({ streams }) => streams.length === 2);
		expect(tables[0].streams).toHaveLength(1);
		expect(withSound.length).toBeGreaterThan(4);
		expect(withSound[0].version).not.toBe(tables[0].version);
	});

	/** How long each of some video segments was held, in seconds. */
	async function waitsFor(audioSource: ReturnType<typeof source>, seconds: number) {
		const sound = new SeparateAudio('lineup-1', audioSource, controller.signal);
		const waits: number[] = [];
		const run = (async () => {
			for (const index of range(0, 39)) {
				const from = Date.now();
				await sound.addTo(video(index), { secondsToEnd: 4 });
				if (controller.signal.aborted) return;
				waits.push((Date.now() - from) / 1000);
				await new Promise((resolve) => setTimeout(resolve, 100));
			}
		})();
		await vi.advanceTimersByTimeAsync(seconds * 1000);
		controller.abort();
		await vi.advanceTimersByTimeAsync(100);
		await run;
		return waits;
	}

	it('sends the first segment after nine seconds, whatever keeps coming', async () => {
		let lists = 0;
		const audioSource = source(
			() => range(0, lists++),
			// Always something new, and never enough
			(index) => createAudioSegment({ time: FIRST_TIME + index * 7680, frames: 4 })
		);

		const waits = await waitsFor(audioSource, 60);
		expect(audioSource.asked.length).toBeGreaterThan(4);
		expect(waits[0]).toBe(9);
	});

	it('holds no segment for longer than fifteen seconds, whatever keeps coming', async () => {
		let lists = 0;
		const startOf = (index: number) => FIRST_TIME + AUDIO_FRAMES * AAC_FRAME_TICKS + index * 7680;
		const audioSource = source(
			() => range(0, lists++),
			(index) => (index === 0 ? audio(0) : createAudioSegment({ time: startOf(index), frames: 4 }))
		);

		const waits = await waitsFor(audioSource, 120);
		expect(waits.slice(0, 2)).toEqual([0, 15]);
		expect(waits.length).toBeGreaterThan(5);
		expect(Math.max(...waits)).toBe(15);
	});

	it.each([0, 3_600, 5_000_000])(
		'does not wait for long when the list names a target duration of %i',
		async (targetDuration) => {
			const audioSource = source(() => [0, 1]);
			const list = await audioSource.readPlaylist();
			audioSource.readPlaylist.mockResolvedValue({ ...list, targetDuration }).mockClear();
			const timers = vi.spyOn(globalThis, 'setTimeout');

			const waits = await waitsFor(audioSource, 60);
			// There is sound for the first two and nothing after them.
			expect(waits.slice(0, 2)).toEqual([0, 0]);
			expect(waits[2]).toBeGreaterThanOrEqual(5);
			expect(waits[2]).toBeLessThanOrEqual(15);
			expect(waits).toHaveLength(40);
			expect(Math.max(...waits.slice(3))).toBe(0);
			expect(loggingMocks.warn).toHaveBeenCalledTimes(1);
			expect(audioSource.readPlaylist.mock.calls.length).toBeLessThan(20);
			const delays = timers.mock.calls.map(([, delay]) => delay ?? 0);
			expect(Math.max(...delays)).toBeLessThanOrEqual(15_000);
		}
	);

	it('asks for the next segment at once when the list names no target duration', async () => {
		const audioSource = source(() => range(0, 9));
		const list = await audioSource.readPlaylist();
		audioSource.readPlaylist.mockResolvedValue({ ...list, targetDuration: 0 });
		const sound = new SeparateAudio('lineup-1', audioSource, controller.signal);

		await sound.addTo(video(0), { secondsToEnd: 60 });
		await vi.advanceTimersByTimeAsync(100);
		const from = Date.now();
		const held = sound.addTo(video(1), { secondsToEnd: 56 }).then(() => Date.now() - from);
		await vi.advanceTimersByTimeAsync(5_000);
		await expect(held).resolves.toBe(0);
	});

	it('gives no sound to segments full of tables, and says so once', async () => {
		const sound = new SeparateAudio(
			'lineup-1',
			source(() => range(0, 9)),
			controller.signal
		);
		const withTables = (index: number, count: number) =>
			concatBytes([video(index), ...range(2, count).map(() => video(index, { frames: 0 }))]);

		await sound.addTo(video(0), { secondsToEnd: 40 });
		for (const index of [1, 2]) {
			const segment = withTables(index, 1_001);
			await expect(sound.addTo(segment, { secondsToEnd: 36 })).resolves.toBe(segment);
		}
		expect(loggingMocks.warn).toHaveBeenCalledTimes(1);

		const { frames, tables } = soundIn([
			await sound.addTo(withTables(3, 1_000), { secondsToEnd: 28 })
		]);
		expect(tables).toHaveLength(1_000);
		expect(tables.every(({ streams }) => streams.length === 2)).toBe(true);
		// Its own sound, without what the two before it did not get
		expect(secondsOf(frames[0])).toBeCloseTo(3 * VIDEO_SECONDS, 0);
		expect(secondsOf(frames.length)).toBeCloseTo(VIDEO_SECONDS, 0);
		expect(loggingMocks.warn).toHaveBeenCalledTimes(1);
	});

	/** The place of a segment in a stretch whose clock starts at 0, and the number of that stretch */
	interface Piece {
		index: number;
		discontinuity: number;
	}

	/**
	 * Play a live channel. The pictures come every four seconds; the list of the sound
	 * runs 20 seconds ahead of them.
	 *
	 * @param soundStartsAt - The video segment beside which the list of the sound begins
	 * @returns For each video segment how long it was held, and from which stretches it
	 *   got sound; the frames of all the sound
	 */
	async function playLive(
		pictures: Piece[],
		sounds: (Piece & { frames: number })[],
		framesPerSegment: number,
		soundStartsAt = 0
	) {
		const startedAt = Date.now();
		const seconds = () => (Date.now() - startedAt) / 1000;
		const listed = sounds.map((piece, sequence) => ({ ...piece, sequence, duration: 4 }));
		const sound = new SeparateAudio(
			'lineup-1',
			{
				readPlaylist: async () => ({
					segments: listed.slice(0, Math.floor(seconds() / 4) + 6 - soundStartsAt),
					targetDuration: 4,
					ended: false
				}),
				readSegment: async ({ index, discontinuity, frames }) => {
					const first = index * framesPerSegment;
					const time = FIRST_TIME + first * AAC_FRAME_TICKS;
					return createAudioSegment({ time, first: discontinuity * 10_000 + first, frames });
				}
			},
			controller.signal
		);
		const held: number[] = [];
		const heard: number[][] = [];
		let frameCount = 0;
		const run = (async () => {
			for (const [at, { index, discontinuity }] of pictures.entries()) {
				const early = Math.max(at * VIDEO_SECONDS - seconds(), 0);
				await new Promise((resolve) => setTimeout(resolve, early * 1000));
				const from = seconds();
				const output = await sound.addTo(video(index), { secondsToEnd: 24, discontinuity });
				held.push(seconds() - from);
				const { units } = readTransportStream(output);
				const numbers = units
					.filter(({ pid }) => pid === 0x101)
					.flatMap(({ data }) => aacFrameNumbers(data));
				heard.push([...new Set(numbers.map((frame) => Math.floor(frame / 10_000)))]);
				frameCount += numbers.length;
			}
		})();
		await vi.advanceTimersByTimeAsync((pictures.length + 5) * 4_000);
		await run;
		return { held, heard, frameCount };
	}

	describe.each([
		['about as long as', 188],
		['longer than', 200]
	])('with sound segments %s those of the picture', (_what, framesPerSegment) => {
		it.each([
			['higher', 8, 0],
			// The sound with the number of the picture could still come.
			['lower', 6, 9]
		])('uses no sound with a %s number, and says so once', async (_which, number, wait) => {
			const pictures = range(0, 11).map((index) => ({ index, discontinuity: 7 }));
			const sounds = range(0, 19).map((index) => ({
				index,
				discontinuity: number,
				frames: framesPerSegment
			}));

			const { held, heard } = await playLive(pictures, sounds, framesPerSegment);
			expect(heard.flat()).toEqual([]);
			expect(held).toEqual([wait, ...range(1, 11).map(() => 0)]);
			expect(loggingMocks.warn).toHaveBeenCalledTimes(1);
			expect(loggingMocks.warn.mock.calls[0][1]).toContain('another discontinuity number');
		});

		it('gives each advertisement its own sound when that of the first is not listed', async () => {
			// Six of 16 seconds, and the clock of each starts at 0.
			const pictures = range(3, 8).flatMap((discontinuity) =>
				range(0, 3).map((index) => ({ index, discontinuity }))
			);
			const sounds = pictures.slice(4).map((piece) => ({
				...piece,
				frames: Math.min(framesPerSegment, 750 - piece.index * framesPerSegment)
			}));

			const { held, heard, frameCount } = await playLive(pictures, sounds, framesPerSegment, 4);
			const own = pictures.map(({ discontinuity }) => [discontinuity]);
			expect(heard).toEqual([[], [], [], [], ...own.slice(4)]);
			// All of it, but for the last tenth of a second of each
			expect(frameCount).toBeGreaterThan(5 * 744);
			expect(Math.max(...held)).toBe(0);
			expect(loggingMocks.warn).toHaveBeenCalledTimes(1);
		});
	});

	it('leaves a gap for a segment that fails twice', async () => {
		const audioSource = source(
			() => range(0, 9),
			(index) => {
				if (index === 2) throw new Error('Segment HTTP 404');
				return audio(index);
			}
		);
		const sound = new SeparateAudio('lineup-1', audioSource, controller.signal);
		const output: Uint8Array[] = [];
		const run = (async () => {
			for (const index of range(0, 4)) {
				output.push(await sound.addTo(video(index), { secondsToEnd: 41 }));
			}
		})();
		await vi.advanceTimersByTimeAsync(2_000);
		await run;

		expect(audioSource.asked).toEqual([0, 1, 2, 2, 3, 4]);
		const { frames } = soundIn(output);
		expect(frames.slice(0, 601)).toEqual([...range(0, 399), ...range(600, 800)]);
		expect(loggingMocks.warn).not.toHaveBeenCalled();
	});

	it('finds its place when the sound is numbered anew, and repeats nothing', async () => {
		let offset = 5_000;
		const audioSource = source(
			() => range(0, 9).map((index) => index + offset),
			(sequence) => audio(sequence - offset)
		);
		const sound = new SeparateAudio('lineup-1', audioSource, controller.signal);
		const output: Uint8Array[] = [];
		const run = (async () => {
			for (const index of range(0, 7)) {
				if (index === 4) {
					offset = 1;
					sound.moveTo(audioSource);
				}
				output.push(await sound.addTo(video(index), { secondsToEnd: 40 - index * 4 }));
			}
		})();
		await vi.advanceTimersByTimeAsync(10_000);
		await run;

		const { frames } = soundIn(output);
		expect(frames).toEqual(range(0, frames.length - 1));
		expect(secondsOf(frames.length)).toBeCloseTo(32, 0);
	});

	it('asks for the new list after a pause, as old segments are gone', async () => {
		let first = 0;
		const audioSource = source(
			() => range(first, first + 5),
			(index) => {
				if (index < first) throw new Error('Segment HTTP 404');
				return audio(index);
			}
		);
		const sound = new SeparateAudio('lineup-1', audioSource, controller.signal);
		await sound.addTo(video(0), { secondsToEnd: 24 });
		first = 100;
		await vi.advanceTimersByTimeAsync(400_000);
		audioSource.asked.length = 0;
		const output = await sound.addTo(video(108), { secondsToEnd: 12 });

		expect(audioSource.asked[0]).toBe(100);
		expect(soundIn([output]).frames.length).toBeGreaterThan(180);
		expect(loggingMocks.warn).not.toHaveBeenCalled();
	});

	it('does not go back beyond a discontinuity', async () => {
		const audioSource = source(() => range(0, 9));
		const readPlaylist = async () => {
			const list = await audioSource.readPlaylist();
			const segments = list.segments.map((segment) => ({
				...segment,
				discontinuity: segment.sequence < 6 ? 0 : 1
			}));
			return { ...list, segments };
		};
		const sound = new SeparateAudio(
			'lineup-1',
			{ ...audioSource, readPlaylist },
			controller.signal
		);
		await sound.addTo(video(0), { secondsToEnd: 8, discontinuity: 1 });

		expect(audioSource.asked).toEqual([8, 7, 6]);
	});

	it('does not wait at the end of a list that is over', async () => {
		const audioSource = source(() => [0]);
		const readPlaylist = async () => ({ ...(await audioSource.readPlaylist()), ended: true });
		const sound = new SeparateAudio(
			'lineup-1',
			{ ...audioSource, readPlaylist },
			controller.signal
		);

		await sound.addTo(video(0), { secondsToEnd: 8 });
		await sound.addTo(video(1), { secondsToEnd: 4 });
		expect(audioSource.asked).toEqual([0]);
		expect(loggingMocks.warn).not.toHaveBeenCalled();
	});

	it('leaves pictures alone that have sound of their own, and asks for no more', async () => {
		const audioSource = source(() => range(0, 9));
		const sound = new SeparateAudio('lineup-1', audioSource, controller.signal);
		const segment = video(0, { otherStreams: [{ type: 0x0f, pid: 0x101 }] });

		await expect(sound.addTo(segment, { secondsToEnd: 40 })).resolves.toBe(segment);
		sound.prepare({ secondsToEnd: 36 });
		await vi.advanceTimersByTimeAsync(0);
		expect(audioSource.readPlaylist).not.toHaveBeenCalled();
	});

	it('leaves segments alone that it cannot read', async () => {
		const sound = new SeparateAudio(
			'lineup-1',
			source(() => range(0, 9)),
			controller.signal
		);
		const withoutTables = video(0).slice(376);

		await expect(sound.addTo(withoutTables, { secondsToEnd: 40 })).resolves.toBe(withoutTables);
	});

	it.each(['close', 'abort'] as const)('lets go of a request that hangs on %s', async (how) => {
		let requestSignal: AbortSignal | undefined;
		const hanging = {
			readPlaylist: (signal: AbortSignal) => {
				requestSignal = signal;
				return new Promise<never>((_resolve, reject) => {
					signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
				});
			},
			readSegment: vi.fn()
		};
		const sound = new SeparateAudio('lineup-1', hanging, controller.signal);
		const adding = sound.addTo(video(0), { secondsToEnd: 40 });
		await vi.advanceTimersByTimeAsync(1_000);
		expect(requestSignal?.aborted).toBe(false);

		if (how === 'close') sound.close();
		else controller.abort();
		await adding;
		expect(requestSignal?.aborted).toBe(true);
		await vi.advanceTimersByTimeAsync(0);
		expect(vi.getTimerCount()).toBe(0);
		expect(loggingMocks.warn).not.toHaveBeenCalled();
	});

	it('asks one thing at a time while a request hangs and the picture goes on', async () => {
		const readPlaylist = vi.fn(() => new Promise<never>(() => {}));
		const sound = new SeparateAudio(
			'lineup-1',
			{ readPlaylist, readSegment: vi.fn() },
			controller.signal
		);
		const run = (async () => {
			for (const index of range(0, 9)) await sound.addTo(video(index), { secondsToEnd: 40 });
		})();
		await vi.advanceTimersByTimeAsync(9_000);

		await run;
		expect(readPlaylist).toHaveBeenCalledTimes(1);
	});
});
