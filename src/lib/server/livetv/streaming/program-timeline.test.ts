import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
	clockPacket,
	createProgramSegment,
	createTablePackets,
	createVideoSegment,
	readClocks,
	readTransportStream,
	type PacketCounters,
	type TsStreamFixture
} from '../../../../test/fixtures/mpeg-ts.js';
import { ticksBetween, tsPackets } from './mpeg-ts';
import { ProgramTimeline } from './program-timeline';

const loggingMocks = vi.hoisted(() => ({
	debug: vi.fn(),
	info: vi.fn(),
	warn: vi.fn(),
	error: vi.fn()
}));

vi.mock('#lib/logging/index.js', () => ({ createChildLogger: () => loggingMocks }));

/** How often times were compared: tells the work that is done, on any machine */
const comparisons = vi.hoisted(() => ({ count: 0 }));

vi.mock('./mpeg-ts', async (importOriginal) => {
	const original = await importOriginal<typeof import('./mpeg-ts')>();
	const counting = (from: number, to: number) => {
		comparisons.count++;
		return original.ticksBetween(from, to);
	};
	return { ...original, ticksBetween: counting };
});

const SECOND = 90_000;
const FRAME = 3600;
const CLOCK_RANGE = 2 ** 33;
const PICTURE = 0x50;
const SOUND = 0x101;
const DATA = 0x1f6;

const picture: TsStreamFixture = { type: 0x1b, pid: PICTURE };
const sound: TsStreamFixture = { type: 0x0f, pid: SOUND };
/** Sent with the stream id of private data */
const ac3: TsStreamFixture = { type: 0x81, pid: SOUND };
/** Sent with the stream id of metadata */
const data: TsStreamFixture = { type: 0x15, pid: DATA };
/** The same on other PIDs, as in a segment that does not fit the layout */
const elsewhere: TsStreamFixture[] = [
	{ type: 0x24, pid: 0x60 },
	{ type: 0x0f, pid: 0x61 }
];

const counters: PacketCounters = new Map();

const segment = (time: number, frames = 5, streams = [picture, sound]) =>
	createProgramSegment({ time, frames, streams, counters });

/** One unit at each of these times */
const units = (stream: TsStreamFixture, times: number[]) =>
	Buffer.concat(
		times.map((time) => createProgramSegment({ time, frames: 1, streams: [stream], counters }))
	);

/** As in the rest of a segment whose start was missed */
function withoutTables(make: () => Uint8Array): Uint8Array {
	const kept = [0, 0x20].map((pid) => [pid, counters.get(pid) ?? 15] as const);
	const whole = make();
	for (const [pid, counter] of kept) counters.set(pid, counter);
	const packets = [...tsPackets(whole)].filter(({ pid }) => pid !== 0 && pid !== 0x20);
	return together(...packets.map(({ offset }) => whole.subarray(offset, offset + 188)));
}

const together = (...parts: Uint8Array[]) => new Uint8Array(Buffer.concat(parts));

/** Sends segments, `|` between them for the start of a stretch. */
function send(...items: (Uint8Array | '|')[]): Uint8Array[] {
	const timeline = new ProgramTimeline('lineup-1');
	const output: Uint8Array[] = [];
	for (const item of items) {
		if (typeof item === 'string') timeline.startStretch();
		else output.push(timeline.apply(item));
	}
	return output;
}

const timesOf = (output: Uint8Array, wanted: number) =>
	readTransportStream(output)
		.units.filter(({ pid }) => pid === wanted)
		.map(({ decoded }) => decoded);

const stepsOf = (times: number[]) =>
	times.slice(1).map((time, index) => ticksBetween(times[index], time));

/** From the last unit of one output to the first one of the next */
const stepBetween = (before: Uint8Array, after: Uint8Array, pid: number) =>
	ticksBetween(timesOf(before, pid).at(-1)!, timesOf(after, pid)[0]);

const warnings = () => loggingMocks.warn.mock.calls.map(([, message]) => message as string);

beforeEach(() => {
	vi.clearAllMocks();
	counters.clear();
});

describe('ProgramTimeline', () => {
	it('joins short advertisements that all start at the same time', () => {
		const output = send(
			segment(5000 * SECOND, 25),
			'|',
			segment(0, 25),
			'|',
			segment(0, 50),
			'|',
			segment(5010 * SECOND, 25)
		);

		const whole = together(...output);
		for (const pid of [PICTURE, SOUND]) {
			expect(stepsOf(timesOf(whole, pid))).toEqual(Array(124).fill(FRAME));
		}
		const clocks = readClocks(whole).map(({ time }) => time);
		expect(stepsOf(clocks)).toEqual(Array(124).fill(FRAME));
		expect(timesOf(whole, PICTURE)[0]).toBe(5000 * SECOND);
		expect(loggingMocks.warn).not.toHaveBeenCalled();
	});

	it('changes the times and nothing else', () => {
		const second = segment(CLOCK_RANGE - 2 * FRAME, 25, [picture, sound, data]);
		const copy = second.slice();
		const [, moved] = send(segment(77_777), '|', second);

		expect(second).toEqual(copy);
		expect(moved).not.toEqual(copy);
		// Moved back by another stretch, it is as it was.
		const [, back] = send(segment(CLOCK_RANGE - 7 * FRAME), '|', moved);
		expect(back).toEqual(copy);

		const before = readTransportStream(copy);
		const after = readTransportStream(moved);
		const offset = ticksBetween(before.units[0].decoded, after.units[0].decoded);
		expect(offset).not.toBe(0);
		expect(after.tables).toEqual(before.tables);
		expect(after.units).toHaveLength(before.units.length);
		after.units.forEach((unit, index) => {
			const { pid, presented, decoded, data } = before.units[index];
			expect([unit.pid, unit.data]).toEqual([pid, data]);
			expect(ticksBetween(presented, unit.presented)).toBe(offset);
			expect(ticksBetween(decoded, unit.decoded)).toBe(offset);
		});
	});

	it('sends segments as they are while no stretch begins, whatever their times', () => {
		const segments = [segment(9 * SECOND), segment(30 * SECOND), segment(0)];
		const output = send(...segments);

		output.forEach((sent, index) => expect(sent).toBe(segments[index]));
	});

	it('does not change the first segment when a stretch begins with it', () => {
		const first = segment(SECOND);
		expect(send('|', first)[0]).toBe(first);
	});

	it('moves a whole stretch by one offset, and keeps a gap in it', () => {
		const [before, first, second] = send(
			segment(500 * SECOND),
			'|',
			segment(0),
			segment(10 * SECOND)
		);

		expect(stepBetween(before, first, PICTURE)).toBe(FRAME);
		expect(stepBetween(first, second, PICTURE)).toBe(10 * SECOND - 4 * FRAME);
		expect(stepBetween(first, second, SOUND)).toBe(10 * SECOND - 4 * FRAME);
	});

	it.each([
		['within a stretch', CLOCK_RANGE - 20 * FRAME, 7 * SECOND, CLOCK_RANGE - 5 * FRAME],
		['in what is sent', CLOCK_RANGE - 25 * FRAME, 7 * SECOND, 900 * SECOND],
		['where two stretches meet', CLOCK_RANGE - 5 * FRAME, 7 * SECOND, 0]
	])('goes on where the clock starts again at 0: %s', (_what, first, second, third) => {
		const frames = 10;
		const output = send(
			segment(first, frames),
			'|',
			segment(second, frames),
			'|',
			segment(third, frames)
		);

		const whole = together(...output);
		expect(stepsOf(timesOf(whole, PICTURE))).toEqual(Array(29).fill(FRAME));
		expect(stepsOf(timesOf(whole, SOUND))).toEqual(Array(29).fill(FRAME));
		expect(stepsOf(readClocks(whole).map(({ time }) => time))).toEqual(Array(29).fill(FRAME));
	});

	describe('a stretch that goes on closely', () => {
		it.each([
			['at once', 5 * FRAME],
			['a tick early, as rounded times do', 5 * FRAME - 1],
			['after a gap of 0.1 s', 5 * FRAME + SECOND / 10]
		])('keeps the times when it does so %s', (_what, time) => {
			const next = segment(time);
			expect(send(segment(0), '|', next)[1]).toBe(next);
		});

		it.each([
			['a longer gap', 5 * FRAME + SECOND / 10 + 1],
			['the time of the last unit', 4 * FRAME]
		])('is moved when there is %s', (_what, time) => {
			const [before, after] = send(segment(0), '|', segment(time));
			expect(stepBetween(before, after, PICTURE)).toBe(FRAME);
		});

		it('keeps the offset that it has', () => {
			const [, first, second] = send(
				segment(500 * SECOND),
				'|',
				segment(0),
				'|',
				segment(5 * FRAME + 500)
			);
			expect(stepBetween(first, second, PICTURE)).toBe(FRAME + 500);
		});

		it('is moved when one of its streams would go back', () => {
			const before = together(segment(0), units(sound, [5 * FRAME, 6 * FRAME]));
			const [first, second] = send(before, '|', segment(5 * FRAME));
			expect(stepBetween(first, second, SOUND)).toBe(FRAME);
		});
	});

	describe('the offset', () => {
		it.each([
			['sound', SOUND, PICTURE, sound],
			['picture', PICTURE, SOUND, picture]
		])('follows the %s when that ends later', (_what, later, earlier, stream) => {
			const longer = together(segment(0), units(stream, [5 * FRAME, 6 * FRAME]));
			const [before, after] = send(longer, '|', segment(900 * SECOND));

			expect(stepBetween(before, after, later)).toBe(FRAME);
			expect(stepBetween(before, after, earlier)).toBe(3 * FRAME);
		});

		describe('with pictures that are shown in another order', () => {
			/** Each is shown so many frames after it is decoded. */
			const pictures = (time: number, delays: number[], pid = PICTURE) =>
				together(
					...delays.map((delay, at) => {
						const decoded = time + at * FRAME;
						const reorderTicks = delay * FRAME;
						return createVideoSegment({
							time: decoded + reorderTicks,
							reorderTicks,
							...{ frames: 1, pid, pmtPid: 0x20, counters }
						});
					})
				);
			const presentedOf = (output: Uint8Array) =>
				readTransportStream(output).units.map(({ presented }) => presented);
			const late = [2, 4, 2, 2, 2];
			const early = [1, 3, 0, 0, 1];

			it.each([
				['is shown sooner', late, [0, 0, 0], 3 * FRAME, FRAME],
				['begins with other delays', early, [1, 3, 0, 0], FRAME, FRAME],
				['is shown later', [0, 0, 0], late, FRAME, 3 * FRAME]
			])(
				'keeps both orders when the next stretch %s',
				(_what, delays, next, decoded, presented) => {
					const [before, after] = send(pictures(500 * SECOND, delays), '|', pictures(0, next));
					expect(stepBetween(before, after, PICTURE)).toBe(decoded);
					const last = Math.max(...presentedOf(before));
					expect(Math.min(...presentedOf(after)) - last).toBe(presented);
				}
			);

			it('keeps both orders when neither the last nor the first picture is the one that counts', () => {
				// Shown as 3, 6, 4, 5 and as 3, 1, 2
				const [before, after] = send(
					pictures(500 * SECOND, [3, 5, 2, 2]),
					'|',
					pictures(0, [3, 0, 0])
				);
				const framesOf = (output: Uint8Array) =>
					presentedOf(output).map((time) => (time - 500 * SECOND) / FRAME);
				expect(framesOf(before)).toEqual([3, 6, 4, 5]);
				expect(framesOf(after)).toEqual([9, 7, 8]);
			});

			it('goes by the last one decoded, also from the segment before', () => {
				const output = send(
					pictures(0, [0, 0, 0]),
					pictures(FRAME, [0]),
					'|',
					pictures(500 * SECOND, [4, 4])
				);
				expect(timesOf(output[2], PICTURE)[0]).toBe(3 * FRAME);
			});

			it('goes by the latest and the earliest of several streams in both orders', () => {
				const [before, after] = send(
					together(pictures(0, [0, 0, 0], 0x70), pictures(0, [2, 2, 2], 0x71)),
					'|',
					together(pictures(90 * SECOND, [2, 2], 0x80), pictures(90 * SECOND, [0, 0], 0x81)),
					'|',
					// Shown last, but decoded first
					together(
						pictures(30 * SECOND + 2 * FRAME, [2, 2], 0x90),
						pictures(30 * SECOND, [5, 5], 0x91)
					)
				).slice(1);
				expect(timesOf(before, 0x81)[0]).toBe(5 * FRAME);
				// The last picture of the second stretch is decoded at 6 and shown at 8 at most.
				expect(Math.min(...presentedOf(after))).toBe(11 * FRAME);
				expect(timesOf(after, 0x91)[0]).toBe(7 * FRAME);
			});

			/** Decoded as I P b b P b b and so on, one clock, cut without regard to the groups */
			const cutInGroups = (first: number, frames: number) =>
				pictures(
					first * FRAME,
					Array.from({ length: frames }, (_, at) =>
						first + at === 0 ? 1 : (first + at) % 3 === 1 ? 3 : 0
					)
				);

			it('changes nothing at a mark within a group of pictures', () => {
				for (const frames of [5, 6, 7]) {
					const next = cutInGroups(frames, 6);
					expect(send(cutInGroups(0, frames), '|', next)[1]).toBe(next);
				}
			});

			it('changes nothing at a thousand of such marks', () => {
				const timeline = new ProgramTimeline('lineup-1');
				const changed: number[] = [];
				for (let at = 0; at < 1000; at++) {
					const next = cutInGroups(at * 4, 4);
					timeline.startStretch();
					if (timeline.apply(next) !== next) changed.push(at);
				}
				expect(changed).toEqual([]);
			});

			it('keeps the offset at such marks when it has one', () => {
				const output = send(
					segment(500 * SECOND, 5, [picture]),
					'|',
					cutInGroups(0, 5),
					'|',
					cutInGroups(5, 5)
				);
				expect(stepBetween(output[1], output[2], PICTURE)).toBe(FRAME);
			});

			it('goes by the last one shown, also from before a mark that changed nothing', () => {
				const output = send(
					pictures(0, [1, 5]),
					'|',
					pictures(2 * FRAME, [1]),
					'|',
					pictures(500 * SECOND, [0, 0])
				);
				// One tick after it, as a stretch of one picture has no steps
				expect(presentedOf(output[2])[0]).toBe(6 * FRAME + 1);
			});

			it('goes by the last one shown, also from the segment before', () => {
				const output = send(
					pictures(0, [1, 5]),
					pictures(2 * FRAME, [1]),
					'|',
					pictures(500 * SECOND, [0, 0])
				);
				expect(presentedOf(output[2])[0]).toBe(7 * FRAME);
			});
		});

		it('follows the stream that starts earlier', () => {
			const early = together(
				units(sound, [900 * SECOND - 2 * FRAME, 900 * SECOND - FRAME]),
				segment(900 * SECOND)
			);
			const [before, after] = send(segment(0), '|', early);

			expect(stepBetween(before, after, SOUND)).toBe(FRAME);
			expect(stepBetween(before, after, PICTURE)).toBe(3 * FRAME);
		});

		it.each([
			['the longest of the last steps', [0, 3000, 9000, 12_000], 6000],
			[
				'no step from long before',
				[0, 9000, ...Array.from({ length: 8 }, (_, at) => 9100 + at * 100)],
				100
			],
			['no gap', [0, 3000, 6000, 6000 + SECOND + 1], 3000],
			['no hole of less than a second', [0, 3600, 7200, 7200 + 84_600, 95_400], 3600],
			['units of changing length', [0, 1920, 3840, 11_520, 13_440, 15_360], 7680],
			['no step just over what may be a unit', [0, 3600, 7200, 7200 + 9001], 3600],
			['a step just as long as may be a unit', [0, 3600, 7200, 7200 + 9000], 9000],
			['long units of changing length', [0, 20_000, 40_000, 80_000], 40_000],
			['long units with a short one', [0, 20_000, 40_000, 41_000, 61_000], 20_000],
			['no hole that is one of two steps', [0, 3600, 3600 + 84_600], 3600],
			['the longer one of two steps that are no holes', [0, 3000, 12_000], 9000],
			['the longer half of the steps', [0, 20_000, 24_000, 44_000, 48_000], 20_000],
			['a step of a second', [0, SECOND], SECOND],
			['a tick when the only step is a longer one', [0, SECOND + 1], 1],
			['a tick when there is no step', [0], 1]
		])('leaves the last unit %s', (_what, times, expected) => {
			const [before, after] = send(units(sound, times), '|', units(sound, [700 * SECOND]));
			expect(stepBetween(before, after, SOUND)).toBe(expected);
		});

		it('takes steps from one segment to the next into account, but not into another stretch', () => {
			const output = send(
				units(sound, [0]),
				units(sound, [5000]),
				'|',
				units(sound, [700 * SECOND]),
				'|',
				units(sound, [0])
			);
			expect(stepBetween(output[1], output[2], SOUND)).toBe(5000);
			expect(stepBetween(output[2], output[3], SOUND)).toBe(1);
		});

		it('goes by the latest unit when the next segment goes back a little', () => {
			const [, before, after] = send(
				units(sound, [0, 3000, 6000]),
				units(sound, [2000]),
				'|',
				units(sound, [700 * SECOND])
			);
			expect(timesOf(after, SOUND)[0]).toBe(9000);
			expect(timesOf(before, SOUND)[0]).toBe(2000);
		});

		it('takes such steps into account also in a stretch that was moved', () => {
			const [, , before, after] = send(
				segment(500 * SECOND),
				'|',
				units(sound, [0]),
				units(sound, [5000]),
				'|',
				units(sound, [700 * SECOND])
			);
			expect(stepBetween(before, after, SOUND)).toBe(5000);
		});

		it('takes no jumps back for steps', () => {
			const back = Array.from({ length: 8 }, (_, at) => units(sound, [(18 - 2 * at) * SECOND]));
			const output = send(
				units(sound, [20 * SECOND, 20 * SECOND + 5000]),
				...back,
				'|',
				units(sound, [700 * SECOND])
			);
			expect(stepBetween(output[8], output[9], SOUND)).toBe(5000);
		});

		it('takes steps of the segments before into account', () => {
			const [, before, after] = send(
				units(sound, [0, 6000]),
				units(sound, [8000]),
				'|',
				units(sound, [700 * SECOND])
			);
			expect(stepBetween(before, after, SOUND)).toBe(6000);
		});

		it('allows for units that are not in the order of their times', () => {
			const [before, after] = send(
				units(sound, [0, 3 * FRAME, FRAME, 2 * FRAME]),
				'|',
				units(sound, [90 * SECOND + FRAME, 90 * SECOND, 90 * SECOND + 2 * FRAME])
			);
			// From the latest one to the earliest one
			const [last, first] = [timesOf(before, SOUND)[1], timesOf(after, SOUND)[1]];
			expect(ticksBetween(last, first)).toBe(3 * FRAME);
		});

		it('goes by the last times when the clock jumped back within a stretch', () => {
			const [, before, after] = send(segment(500 * SECOND), segment(0), '|', segment(40 * SECOND));
			expect(stepBetween(before, after, PICTURE)).toBe(FRAME);
		});

		it('goes by the last and the first times when the clock jumps back within a segment', () => {
			const jumping = (time: number) => together(segment(time + 500 * SECOND), segment(time));
			const [before, after] = send(jumping(0), '|', jumping(40 * SECOND));
			expect(stepBetween(before, after, PICTURE)).toBe(FRAME);
		});

		it.each([0.2, 0.48, 0.96, 1])('is not changed by metadata that comes every %d s', (seconds) => {
			const withData = (time: number) => {
				const count = Math.ceil(10 / seconds);
				const times = Array.from({ length: count }, (_, at) => time + at * seconds * SECOND);
				return together(segment(time, 250), units(data, times));
			};
			const output = send(withData(5000 * SECOND), '|', withData(0), '|', withData(0));

			const whole = together(...output);
			expect(stepsOf(timesOf(whole, PICTURE))).toEqual(Array(749).fill(FRAME));
			expect(stepsOf(timesOf(whole, SOUND))).toEqual(Array(749).fill(FRAME));
		});

		it.each([
			['named by a table', (make: () => Uint8Array) => make()],
			['that no table names', withoutTables]
		])('is not changed by a subtitle ahead of streams %s', (_what, tables) => {
			for (const stream of [picture, sound]) {
				const withData = (time: number) => () =>
					together(
						segment(0, 5, [stream]),
						withoutTables(() => units(data, [time]))
					);
				const ahead = tables(withData(5 * FRAME + 0.8 * SECOND));
				const [before, after] = send(ahead, '|', tables(withData(0)));
				expect(stepBetween(before, after, stream.pid)).toBe(FRAME);
			}
		});

		it('goes by the program map, not by the stream id', () => {
			// Private data without a descriptor, with the stream id of sound
			const other = { type: 0x06, pid: DATA };
			const streams = [picture, other];
			const longer = together(
				segment(0, 5, streams),
				withoutTables(() => units(other, [5 * FRAME, 6 * FRAME]))
			);
			const [before, after] = send(longer, '|', segment(0, 5, streams));
			expect(stepBetween(before, after, PICTURE)).toBe(FRAME);
		});

		it('takes private data that no table names for no sound', () => {
			// With the stream id that AC-3 and subtitles share
			const subtitle = { type: 0x81, pid: DATA };
			const withSubtitle = (time: number) =>
				together(
					segment(0),
					withoutTables(() => units(subtitle, [time]))
				);
			const [before, after] = send(withSubtitle(SECOND), '|', withSubtitle(0));
			expect(stepBetween(before, after, PICTURE)).toBe(FRAME);
		});

		it.each([
			['the picture goes on at once', 6, 5 * FRAME],
			['the clock starts anew', 6, 0],
			['it ends more than a second later', 30, 0]
		])('follows AC-3 that ends later when %s', (_what, frames, time) => {
			const streams = [picture, ac3];
			const more = Array.from({ length: frames }, (_, at) => (5 + at) * FRAME);
			const longer = together(
				segment(0, 5, streams),
				withoutTables(() => units(ac3, more))
			);
			const [before, after] = send(longer, '|', segment(time, 5, streams));

			expect(stepBetween(before, after, SOUND)).toBe(FRAME);
			expect(stepBetween(before, after, PICTURE)).toBe((frames + 1) * FRAME);
		});

		it('follows AC-3 also where a segment has no program map', () => {
			const streams = [picture, ac3];
			const longer = together(
				segment(0, 5, streams),
				withoutTables(() => units(ac3, [5 * FRAME, 6 * FRAME]))
			);
			const [before, after] = send(
				longer,
				'|',
				withoutTables(() => segment(0, 5, streams))
			);
			expect(stepBetween(before, after, SOUND)).toBe(FRAME);
		});

		it('follows each of several sounds by its PID', () => {
			const other = { type: 0x0f, pid: 0x102 };
			/** The second one ends and begins four frames later. */
			const sounds = (time: number) =>
				together(
					segment(time, 5, [sound]),
					withoutTables(() => segment(time + 4 * FRAME, 5, [other]))
				);
			const [before, after] = send(sounds(0), '|', sounds(700 * SECOND));
			expect(stepBetween(before, after, SOUND)).toBe(FRAME);
			expect(stepBetween(before, after, 0x102)).toBe(FRAME);
		});

		it('is the later one also where one stream has to go back and the other one on', () => {
			const longer = together(
				segment(50 * SECOND),
				units(
					sound,
					[5, 6].map((at) => 50 * SECOND + at * FRAME)
				)
			);
			const [before, after] = send(longer, '|', segment(50 * SECOND + 6 * FRAME));

			expect(stepBetween(before, after, SOUND)).toBe(FRAME);
			expect(stepBetween(before, after, PICTURE)).toBe(3 * FRAME);
		});

		it('does not follow other streams with a clock of their own', () => {
			const before = together(segment(0), units(data, [800 * SECOND]));
			const [first, second] = send(before, '|', segment(0, 5, [picture, data]));

			expect(stepBetween(first, second, PICTURE)).toBe(FRAME);
		});

		it('follows other streams when there is nothing else', () => {
			const [before, after] = send(units(data, [0, 5000]), '|', units(data, [700 * SECOND]));
			expect(stepBetween(before, after, DATA)).toBe(5000);
		});

		it('follows the stream of its PID when there are only others', () => {
			const more = { type: 0x15, pid: 0x62 };
			const [before, after] = send(
				together(units(data, [0, 5000]), units(more, [300 * SECOND])),
				'|',
				units(data, [700 * SECOND])
			);
			expect(stepBetween(before, after, DATA)).toBe(5000);
		});

		it('goes from the latest end to the earliest start when no PID is in both stretches', () => {
			const before = together(
				segment(500 * SECOND),
				units(sound, [500 * SECOND + 5 * FRAME]),
				units(data, [600 * SECOND])
			);
			const after = together(
				units({ type: 0x15, pid: 0x62 }, [0]),
				units(elsewhere[1], [7 * SECOND - FRAME]),
				segment(7 * SECOND, 5, elsewhere)
			);
			const output = send(before, '|', after);

			const step = ticksBetween(timesOf(output[0], SOUND).at(-1)!, timesOf(output[1], 0x61)[0]);
			expect(step).toBe(FRAME);
			expect(timesOf(output[1], 0x60)[0]).toBe(500 * SECOND + 7 * FRAME);
		});

		it('forgets a stream that was missing for long', () => {
			const hours = 3600 * SECOND;
			const pictures = Array.from({ length: 11 }, (_, index) =>
				segment(14 * hours + index * 5 * FRAME, 5, [picture])
			);
			const output = send(segment(0), ...pictures, '|', segment(0));

			expect(stepBetween(output[11], output[12], PICTURE)).toBe(FRAME);
		});

		it('does not count segments without times as missing it', () => {
			const table = () => new Uint8Array(createTablePackets(0, 0, [0, 1, 0xe0, 0x20], counters));
			const output = send(segment(SECOND), ...Array.from({ length: 11 }, table), '|', segment(0));
			expect(stepBetween(output[0], output[12], PICTURE)).toBe(FRAME);
		});

		it.each([
			['for a moment', [1]],
			['in ten segments', [10]],
			['twice', [6, 6]]
		])('remembers a stream that was missing %s', (_what, gaps) => {
			let time = 0;
			const items = [segment(time, 1)];
			for (const count of gaps) {
				// Half a second ahead of the pictures
				items.push(units(sound, [time + SECOND / 2]));
				for (let index = 0; index < count; index++) {
					items.push(segment((time += FRAME), 1, [picture]));
				}
			}
			const output = send(...items, '|', segment(0));

			const sent = output.slice(0, -1).findLast((part) => timesOf(part, SOUND).length > 0)!;
			expect(stepBetween(sent, output.at(-1)!, SOUND)).toBeGreaterThan(0);
		});
	});

	describe('a stretch on other PIDs', () => {
		const clocksOf = (output: Uint8Array[]) =>
			stepsOf(readClocks(together(...output)).map(({ time }) => time));

		it.each([
			['starts anew', 0],
			['goes on where it was', 100 * SECOND + 5 * FRAME]
		])('is not gone back over by a programme that %s', (_what, time) => {
			const output = send(
				segment(100 * SECOND),
				'|',
				...[0, 5, 10].map((at) => segment(at * FRAME, 5, elsewhere)),
				'|',
				segment(time)
			);

			expect(clocksOf(output)).toEqual(Array(24).fill(FRAME));
			expect(timesOf(output[4], PICTURE)[0]).toBe(100 * SECOND + 20 * FRAME);
			expect(timesOf(output[4], SOUND)[0]).toBe(100 * SECOND + 20 * FRAME);
		});

		it.each([
			['picture', [elsewhere[0], sound], 0x60, PICTURE],
			['sound', [picture, elsewhere[1]], 0x61, SOUND]
		])('is followed by the %s if only that has another PID', (_what, streams, pid, next) => {
			const own = streams.find((stream) => stream.pid === pid)!;
			const longer = together(
				segment(0, 5, streams),
				withoutTables(() => units(own, [5 * FRAME, 6 * FRAME]))
			);
			const output = send(segment(100 * SECOND), '|', longer, '|', segment(0));

			const step = ticksBetween(timesOf(output[1], pid).at(-1)!, timesOf(output[2], next)[0]);
			expect(step).toBe(FRAME);
		});

		it('goes from the latest end to the earliest start of several of a kind', () => {
			const soundAt = (pid: number) => ({ type: 0x0f, pid });
			const before = together(
				segment(0, 9, [soundAt(0x70)]),
				withoutTables(() => segment(0, 5, [soundAt(0x71)]))
			);
			const after = together(
				segment(7 * SECOND, 5, [soundAt(0x80)]),
				withoutTables(() => segment(7 * SECOND - 3 * FRAME, 5, [soundAt(0x81)]))
			);
			const [, next] = send(before, '|', after);

			expect(timesOf(next, 0x81)[0]).toBe(9 * FRAME);
			expect(timesOf(next, 0x80)[0]).toBe(12 * FRAME);
		});

		it('takes the same offset as if each end was held against each start', () => {
			const stream = (pid: number, start: number, frames: number) => ({ pid, start, frames });
			const ends = [stream(0x70, 0, 5), stream(0x71, 3, 9), stream(0x72, 1, 7)];
			const starts = [stream(0x80, 6, 3), stream(0x81, 2, 1), stream(0x82, 4, 2)];
			const all = (streams: typeof ends, time: number) =>
				together(
					...streams.map(({ pid, start, frames }) =>
						withoutTables(() => segment(time + start * FRAME, frames, [{ type: 0x0f, pid }]))
					)
				);
			const [before, after] = send(all(ends, 50 * SECOND), '|', all(starts, 0));

			const steps = ends.flatMap((end) =>
				starts.map((start) =>
					ticksBetween(timesOf(before, end.pid).at(-1)!, timesOf(after, start.pid)[0])
				)
			);
			expect(Math.min(...steps)).toBe(FRAME);
		});

		it('may have thousands of PIDs', () => {
			const count = 3500;
			// The streams end and begin in turn at eight times.
			const many = (firstPid: number, time: number) =>
				together(
					...Array.from({ length: count }, (_, at) => {
						const unit = withoutTables(() => segment(time + (at % 8) * FRAME, 1, [sound]));
						for (const { offset } of tsPackets(unit)) {
							unit[offset + 1] = (unit[offset + 1] & 0xe0) | ((firstPid + at) >> 8);
							unit[offset + 2] = (firstPid + at) & 0xff;
						}
						return unit;
					})
				);
			const [before, after] = [many(0x100, 50 * SECOND), many(0x1000, 0)];
			comparisons.count = 0;
			const output = send(before, '|', after)[1];

			expect(timesOf(output, 0x1000)[0]).toBe(50 * SECOND + 7 * FRAME + 1);
			// Some for each stream, not some for each pair
			expect(comparisons.count).toBeLessThan(50 * count);
		});

		it('is not followed by the time of metadata on a PID that is a picture now', () => {
			const metadata: TsStreamFixture = { type: 0x15, pid: PICTURE };
			const before = together(
				segment(0, 5, [sound, metadata]),
				withoutTables(() => units(metadata, [800 * SECOND]))
			);
			const [first, second] = send(before, '|', segment(0));
			expect(stepBetween(first, second, SOUND)).toBe(FRAME);
		});

		it('is followed by kind when a PID has another kind now', () => {
			/** The sound ends and begins three frames later. */
			const swapped = (time: number, picturePid: number, soundPid: number) => {
				const streams = [{ type: 0x1b, pid: picturePid }];
				const later = { type: 0x0f, pid: soundPid };
				return together(
					segment(time, 5, streams),
					withoutTables(() => segment(time + 3 * FRAME, 5, [later]))
				);
			};
			const [before, after] = send(
				swapped(50 * SECOND, PICTURE, SOUND),
				'|',
				swapped(0, SOUND, PICTURE)
			);
			expect(ticksBetween(timesOf(before, PICTURE).at(-1)!, timesOf(after, SOUND)[0])).toBe(FRAME);
			expect(ticksBetween(timesOf(before, SOUND).at(-1)!, timesOf(after, PICTURE)[0])).toBe(FRAME);
		});

		it('is followed also by a stretch of another kind', () => {
			const output = send(
				segment(100 * SECOND, 5, [picture]),
				'|',
				segment(0, 50, [sound]),
				'|',
				segment(0, 5, [picture])
			);
			// The sound begins when the last picture has been shown, two frames after its decoding.
			expect(timesOf(output[1], SOUND)[0]).toBe(100 * SECOND + 7 * FRAME);
			expect(timesOf(output[2], PICTURE)[0]).toBe(100 * SECOND + 57 * FRAME);
		});

		it('is followed by other streams, too, when there is nothing else', () => {
			const more = { type: 0x15, pid: 0x62 };
			const output = send(
				units(data, [0, 5000]),
				'|',
				units(more, [0, 5000, 10_000]),
				'|',
				units(data, [0])
			);
			expect(timesOf(output[2], DATA)[0]).toBe(25_000);
		});

		it.each([
			['another kind', [picture]],
			['the same kind', [picture, { type: 0x0f, pid: 0x102 }]]
		])('of %s does not let a stream go back that ended before it', (_what, streams) => {
			const longer = together(
				segment(0, 5, [picture, { type: 0x0f, pid: 0x102 }, sound]),
				withoutTables(() =>
					units(
						sound,
						[5, 6, 7, 8].map((at) => at * FRAME)
					)
				)
			);
			const output = send(
				longer,
				'|',
				segment(0, 1, streams),
				'|',
				segment(0, 5, [...streams, sound])
			);

			expect(stepBetween(output[0], output[2], SOUND)).toBe(FRAME);
		});
	});

	describe('clock references', () => {
		it('keep their extension, and move on PIDs without a stream', () => {
			const clock = clockPacket(0x99, 40, counters);
			clock[10] |= 1;
			clock[11] = 0x23;
			const [, after] = send(segment(SECOND), '|', together(segment(0), clock));

			expect(readClocks(after).at(-1)).toEqual({
				pid: 0x99,
				time: SECOND + 5 * FRAME + 40,
				extension: 0x123
			});
		});

		it('move in a segment in which no unit starts', () => {
			const [, , after] = send(
				segment(SECOND),
				'|',
				segment(0),
				new Uint8Array(clockPacket(PICTURE, 40, counters))
			);
			expect(readClocks(after)[0].time).toBe(SECOND + 5 * FRAME + 40);
		});

		it('move also where the field claims to be longer than the packet', () => {
			const damaged = clockPacket(PICTURE, 40, counters);
			damaged[3] |= 0x10;
			damaged[4] = 250;
			const [, after] = send(segment(SECOND), '|', together(segment(0), damaged));

			expect(readClocks(after).at(-1)!.time).toBe(SECOND + 5 * FRAME + 40);
			expect(after.subarray(-176)).toEqual(new Uint8Array(damaged.subarray(-176)));
		});

		it('are not taken for one of the original stream', () => {
			const original = clockPacket(PICTURE, 40, counters);
			original[5] = 0x08;
			const [, after] = send(segment(SECOND), '|', together(segment(0), original));

			expect(after.subarray(-188)).toEqual(new Uint8Array(original));
		});

		it('are not looked for in a field that is too short', () => {
			const short = clockPacket(PICTURE, 40, counters);
			short[4] = 6;
			const [, after] = send(segment(SECOND), '|', together(segment(0), short));

			expect(after.subarray(-188)).toEqual(new Uint8Array(short));
		});
	});

	describe('what cannot be put on the timeline', () => {
		/** Marks the packets of one PID as scrambled. */
		function scramble(clear: Uint8Array, pid = PICTURE): Uint8Array {
			const scrambled = clear.slice();
			for (const packet of tsPackets(clear)) {
				if (packet.pid === pid) scrambled[packet.offset + 3] |= 0x80;
			}
			return scrambled;
		}

		it('sends scrambled segments as they are, and begins the stretch after them', () => {
			const scrambled = [scramble(segment(0)), scramble(segment(5 * FRAME))];
			const output = send(
				segment(SECOND),
				'|',
				...scrambled,
				segment(10 * FRAME),
				scramble(segment(15 * FRAME))
			);

			expect(output[1]).toBe(scrambled[0]);
			expect(output[2]).toBe(scrambled[1]);
			expect(stepBetween(output[0], output[3], PICTURE)).toBe(FRAME);
			expect(timesOf(output[4], SOUND)[0]).toBe(15 * FRAME);
			expect(warnings()).toEqual([expect.stringContaining('[ProgramTimeline] The times of')]);
			expect(loggingMocks.warn.mock.calls[0][0]).toEqual({ lineupItemId: 'lineup-1' });
		});

		it('does not warn of scrambled segments that need no other times', () => {
			const scrambled = scramble(segment(0));
			expect(send(scrambled, segment(5 * FRAME))[0]).toBe(scrambled);
			expect(loggingMocks.warn).not.toHaveBeenCalled();
		});

		it('begins a stretch after a segment that has only a clock reference', () => {
			const clock = new Uint8Array(clockPacket(PICTURE, 0, counters));
			const output = send(segment(SECOND), '|', clock, segment(0));

			expect(output[1]).toBe(clock);
			expect(stepBetween(output[0], output[2], PICTURE)).toBe(FRAME);
			expect(warnings()).toHaveLength(1);
		});

		it('begins a stretch after a segment without any times, and says nothing', () => {
			const table = new Uint8Array(createTablePackets(0, 0, [0, 1, 0xe0, 0x20], counters));
			const output = send(segment(SECOND), '|', table, segment(0));

			expect(output[1]).toBe(table);
			expect(stepBetween(output[0], output[2], PICTURE)).toBe(FRAME);
			expect(loggingMocks.warn).not.toHaveBeenCalled();
		});

		it('tells that a stretch is to begin until it has', () => {
			const timeline = new ProgramTimeline('lineup-1');
			const seen = [timeline.startsStretch];
			timeline.apply(segment(SECOND));
			timeline.startStretch();
			seen.push(timeline.startsStretch);
			timeline.apply(scramble(segment(0)));
			seen.push(timeline.startsStretch);
			timeline.apply(segment(0));
			seen.push(timeline.startsStretch);

			expect(seen).toEqual([false, true, true, false]);
		});
	});

	it('begins anew after something else was sent', () => {
		const timeline = new ProgramTimeline('lineup-1');
		timeline.apply(segment(SECOND));
		timeline.startStretch();
		timeline.apply(segment(0));
		timeline.startStretch();
		timeline.reset();
		expect(timeline.startsStretch).toBe(false);
		timeline.startStretch();
		const next = segment(0);

		expect(timeline.apply(next)).toBe(next);
	});

	describe('a PES header', () => {
		/** Leaves so many bytes in the first packet of the last unit; packets of others come after it. */
		function splitLastHeader(whole: Uint8Array, pid: number, size: number): Uint8Array[] {
			const start = [...tsPackets(whole)].findLast(
				(packet) => packet.pid === pid && packet.starts
			)!;
			const header = [...whole.subarray(start.offset, start.offset + 4)];
			const packet = (body: Uint8Array, flags: number, step: number) => {
				const spare = 184 - body.length;
				const field = Buffer.alloc(spare, 0xff);
				if (spare > 0) field[0] = spare - 1;
				if (spare > 1) field[1] = 0;
				const counter = (header[3] + step) & 0x0f;
				const control = (spare > 0 ? 0x30 : 0x10) | counter;
				return Buffer.concat([
					Buffer.from([0x47, flags | (pid >> 8), pid & 0xff, control]),
					field,
					body
				]);
			};
			const payload = whole.subarray(start.payload, start.offset + 188);
			const rest = whole.slice(start.offset + 188);
			for (const { offset, pid: other } of tsPackets(rest)) {
				if (other === pid)
					rest[offset + 3] = (rest[offset + 3] & 0xf0) | ((rest[offset + 3] + 1) & 0x0f);
			}
			return [
				whole.slice(0, start.offset),
				packet(payload.subarray(0, size), 0x40, 0),
				packet(payload.subarray(size), 0, 1),
				rest
			];
		}

		it.each([1, 3, 7, 8, 9, 12, 14, 18, 19])('may be split after %i bytes', (size) => {
			const [start, first, second, rest] = splitLastHeader(segment(0), PICTURE, size);
			const between = units(data, [0]).subarray(-188);
			const [, after] = send(segment(SECOND), '|', together(start, first, between, second, rest));

			const pictures = readTransportStream(after).units.filter(({ pid }) => pid === PICTURE);
			expect(stepsOf(pictures.map(({ decoded }) => decoded))).toEqual(Array(4).fill(FRAME));
			expect(stepsOf(pictures.map(({ presented }) => presented))).toEqual(Array(4).fill(FRAME));
			expect(pictures[0].decoded).toBe(SECOND + 5 * FRAME);
			expect(loggingMocks.warn).not.toHaveBeenCalled();
		});

		it('that is cut by the end of its segment stays as it is, with a warning', () => {
			const cut = (time: number) => {
				const [start, first] = splitLastHeader(segment(time), PICTURE, 12);
				return together(start, first);
			};
			const [, after, next] = send(segment(SECOND), '|', cut(0), cut(5 * FRAME));

			const end = after.slice(-12);
			expect(end).toEqual(cut(0).slice(-12));
			expect(timesOf(after.subarray(0, -188), PICTURE)[3]).toBe(SECOND + 8 * FRAME);
			expect(timesOf(next.subarray(0, -188), PICTURE)[0]).toBe(SECOND + 10 * FRAME);
			expect(warnings()).toEqual([expect.stringContaining('ends within a PES header')]);
		});

		it('that is cut in a segment that needs no other times is no trouble', () => {
			const [start, first] = splitLastHeader(segment(0), PICTURE, 12);
			send(together(start, first));
			expect(loggingMocks.warn).not.toHaveBeenCalled();
		});

		it('that goes on in a scrambled packet cannot be moved', () => {
			const [start, first, second, rest] = splitLastHeader(segment(0), PICTURE, 12);
			second[3] |= 0x80;
			const next = together(start, first, second, rest);

			expect(send(segment(SECOND), '|', next)[1]).toBe(next);
			expect(warnings()).toEqual([expect.stringContaining('cannot be read')]);
		});

		it('that never ends before the next one is passed over', () => {
			const [start, first] = splitLastHeader(segment(0), SOUND, 12);
			const [, after] = send(segment(SECOND), '|', together(start, first, segment(5 * FRAME)));

			const last = after.subarray(start.length + first.length);
			expect(timesOf(last, SOUND)[0]).toBe(SECOND + 10 * FRAME);
			expect(loggingMocks.warn).not.toHaveBeenCalled();
		});

		it('is moved on a PID that no table names, too', () => {
			const extra = createProgramSegment({ time: 0, unlisted: [0x300], counters });
			const [, after] = send(segment(SECOND), '|', extra);
			expect(timesOf(after, 0x300)[0]).toBe(SECOND + 5 * FRAME);
		});

		it('is not looked for in packets without content', () => {
			const empty = units({ type: 0x15, pid: 0x1fff }, [0]).subarray(-188);
			const [, after] = send(segment(SECOND), '|', together(segment(0), empty));
			expect(after.subarray(-188)).toEqual(new Uint8Array(empty));
		});

		it('without times stays as it is', () => {
			const bare = segment(5 * FRAME, 1, [sound]);
			const { payload } = [...tsPackets(bare)].at(-1)!;
			bare[payload + 7] = 0;
			const [, after] = send(segment(SECOND), '|', together(segment(0), bare));
			expect(after.subarray(-188)).toEqual(bare.subarray(-188));
		});
	});

	it('leaves bytes between the packets where they are', () => {
		const next = segment(0);
		const at = 4 * 188;
		const broken = together(next.subarray(0, at), new Uint8Array(50), next.subarray(at));
		const [, , whole, after] = [null, ...send(segment(SECOND), '|', next, '|', broken)];

		expect(after).toHaveLength(broken.length);
		expect(after!.subarray(at, at + 50)).toEqual(new Uint8Array(50));
		const repaired = together(after!.subarray(0, at), after!.subarray(at + 50));
		expect(stepBetween(whole!, repaired, PICTURE)).toBe(FRAME);
		expect(stepsOf(timesOf(repaired, PICTURE))).toEqual(Array(4).fill(FRAME));
	});
});
