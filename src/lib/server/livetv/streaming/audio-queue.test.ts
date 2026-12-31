import { describe, expect, it } from 'vitest';
import { AudioQueue, type LoadedAudio } from './audio-queue';
import { addTicks } from './mpeg-ts';

const SECOND = 90_000;
const HOUR = 3600 * SECOND;

/** Sound in units of 0.1 s; times in seconds after `clock`. */
function sound(
	sequence: number,
	from: number,
	to: number,
	{ clock = 0, ...more }: Partial<LoadedAudio> & { clock?: number } = {}
): LoadedAudio {
	const units = [];
	for (let time = from; time < to - 0.01; time += 0.1) {
		const ticks = addTicks(clock, Math.round(time * SECOND));
		units.push({ time: ticks, packets: new Uint8Array(188) });
	}
	return {
		sequence,
		units,
		end: addTicks(clock, to * SECOND),
		format: { type: 0x0f, descriptors: new Uint8Array(0) },
		lead: new Uint8Array(0),
		open: false,
		...more
	};
}

/** Pictures of 25 per second. */
function pictures(from: number, to: number, clock = 0, discontinuity?: number) {
	const start = addTicks(clock, from * SECOND);
	return { start, end: addTicks(clock, (to - 0.04) * SECOND), discontinuity };
}

/** From when to when there is sound, in seconds. */
function range(units: { time: number }[], clock = 0): [number, number] | null {
	if (units.length === 0) return null;
	const at = (time: number) => Math.round(addTicks(time, -clock) / (SECOND / 10)) / 10;
	return [at(units[0].time), at(units[units.length - 1].time)];
}

describe('AudioQueue', () => {
	it('hands out each unit once when the segments are cut differently', () => {
		const queue = new AudioQueue();
		const taken: number[] = [];
		let loaded = 0;
		for (let index = 0; index < 20; index++) {
			const span = pictures(index * 6, (index + 1) * 6);
			while (!queue.covers(span)) queue.add(sound(loaded, loaded * 3.5, ++loaded * 3.5));
			taken.push(...queue.take(span).map(({ time }) => time / 9000));
		}

		expect(taken).toEqual(Array.from({ length: 1200 }, (_, index) => index));
	});

	it('drops sound from before the first picture', () => {
		const queue = new AudioQueue();
		queue.add(sound(1, 0, 6));
		queue.add(sound(2, 6, 12));

		const span = pictures(4, 10);
		expect(queue.covers(span)).toBe(true);
		expect(queue.beginsAfter(span)).toBe(false);
		expect(range(queue.take(span))).toEqual([4, 9.9]);
	});

	it('leaves the first pictures without sound when it starts later', () => {
		const queue = new AudioQueue();
		queue.add(sound(1, 2, 8));

		const span = pictures(0, 6);
		expect(queue.beginsAfter(span)).toBe(true);
		expect(range(queue.take(span))).toEqual([2, 5.9]);
	});

	it('takes sound a little after its pictures, but not much', () => {
		const queue = new AudioQueue();
		queue.add(sound(1, 0, 5.9));
		expect(queue.covers(pictures(0, 6))).toBe(true);
		queue.take(pictures(0, 6));
		queue.add(sound(2, 5.9, 11));
		expect(range(queue.take(pictures(6, 12)))).toEqual([5.9, 10.9]);

		expect(queue.covers(pictures(12, 18))).toBe(false);
		queue.take(pictures(12, 18));
		queue.add(sound(3, 11, 22));
		expect(range(queue.take(pictures(18, 24)))).toEqual([17.8, 21.9]);
	});

	it('lets the sound go on where a segment of pictures was skipped', () => {
		const queue = new AudioQueue();
		queue.add(sound(1, 0, 18));

		expect(range(queue.take(pictures(0, 6)))).toEqual([0, 5.9]);
		expect(range(queue.take(pictures(12, 18)))).toEqual([6, 17.9]);
	});

	it.each([
		['keeps late sound out when a stretch begins after a jump', 10, true, 10],
		['lets late sound through when a stretch goes on closely', 6, true, 5.9],
		['lets late sound through within a stretch', 10, false, 5.9]
	])('%s', (_what, from, startsStretch, expected) => {
		const queue = new AudioQueue();
		queue.add(sound(1, 0, 6.1));
		queue.take({ ...pictures(0, 5.9) });
		queue.add(sound(2, from, from + 6));

		const units = queue.take({ ...pictures(from, from + 6), startsStretch });
		expect(range(units)![0]).toBe(expected);
	});

	it('goes on when the clock starts again at 0', () => {
		const clock = 2 ** 33 - 7 * SECOND;
		const queue = new AudioQueue();
		queue.add(sound(1, 0, 6, { clock }));
		queue.add(sound(2, 6, 12, { clock }));

		expect(range(queue.take(pictures(0, 6, clock)), clock)).toEqual([0, 5.9]);
		expect(range(queue.take(pictures(6, 12, clock)), clock)).toEqual([6, 11.9]);
	});

	it('tells two advertisements with the same times apart by their numbers', () => {
		const queue = new AudioQueue();
		queue.add(sound(1, 5, 10, { discontinuity: 3 }));
		queue.add(sound(2, 0, 5, { discontinuity: 4 }));
		queue.add(sound(3, 5, 10, { discontinuity: 4 }));

		expect(range(queue.take(pictures(5, 9, 0, 3)))).toEqual([5, 8.9]);
		// The rest of the first one does not go into the second.
		expect(range(queue.take(pictures(0, 5, 0, 4)))).toEqual([0, 4.9]);
		expect(range(queue.take(pictures(5, 10, 0, 4)))).toEqual([5, 9.9]);
	});

	it('does not wait for sound from before a discontinuity that is over', () => {
		const queue = new AudioQueue();
		queue.add(sound(1, 0, 4, { discontinuity: 0 }));
		expect(queue.covers(pictures(0, 6, 0, 0))).toBe(false);

		queue.add(sound(2, 0, 4, { clock: HOUR, discontinuity: 1 }));
		expect(queue.covers(pictures(0, 6, 0, 0))).toBe(true);
		expect(range(queue.take(pictures(0, 6, 0, 0)))).toEqual([0, 3.9]);
		expect(range(queue.take(pictures(0, 4, HOUR, 1)), HOUR)).toEqual([0, 3.9]);
	});

	it.each([
		['forward', HOUR],
		['back', 20 * HOUR]
	])('finds the sound again after the clock jumps %s without a mark', (_where, clock) => {
		const queue = new AudioQueue();
		queue.add(sound(1, 0, 6));
		queue.take(pictures(0, 5));

		queue.add(sound(2, 0, 6, { clock }));
		const span = pictures(0, 6, clock);
		expect(queue.covers(span)).toBe(true);
		expect(range(queue.take(span), clock)).toEqual([0, 5.9]);
		expect(queue.isEmpty).toBe(true);
	});

	it('does not collect sound that never fits', () => {
		const queue = new AudioQueue();
		const far: unknown[] = [];
		for (let index = 0; index < 100; index++) {
			queue.add(sound(index, index * 6, index * 6 + 6, { clock: HOUR }));
			far.push(...queue.take(pictures(index * 6, index * 6 + 6)));
		}

		expect(far).toEqual([]);
		expect(queue['segments'].length).toBeLessThanOrEqual(5);
	});

	it('gets through a segment of very many units', () => {
		const count = 300_000;
		const units = Array.from({ length: count }, (_, time) => ({
			time,
			packets: new Uint8Array(0)
		}));
		const queue = new AudioQueue();
		queue.add({ ...sound(1, 0, 1), units, end: count });

		const startedAt = performance.now();
		expect(queue.take({ start: 0, end: count })).toHaveLength(count);
		// Milliseconds, but minutes when each unit moves all the others
		expect(performance.now() - startedAt).toBeLessThan(5_000);
	});

	it('does not hold more than 16 MB, and drops the oldest first', () => {
		const queue = new AudioQueue();
		const large = (sequence: number) => {
			const segment = sound(sequence, sequence, sequence + 1);
			segment.units[0].packets = new Uint8Array(3 * 1024 * 1024);
			return segment;
		};
		for (let index = 0; index < 20; index++) queue.add(large(index));

		expect(range(queue.take(pictures(0, 30)))).toEqual([15, 19.9]);
	});

	it('drops sound that is over, and tells so', () => {
		const queue = new AudioQueue();
		queue.add(sound(1, 0, 6));
		queue.add(sound(2, 6, 12));
		const span = pictures(7, 13);

		expect(queue.dropPast(span)).toBe(true);
		expect(queue.dropPast(span)).toBe(false);
		expect(queue['segments'].map(({ sequence }) => sequence)).toEqual([2]);
	});

	it('keeps the sound of the next stretch, whose clock may be behind', () => {
		const queue = new AudioQueue();
		queue.add(sound(1, 0, 6, { discontinuity: 4 }));

		expect(queue.dropPast(pictures(100, 106, 0, 3))).toBe(false);
		expect(range(queue.take(pictures(0, 6, 0, 4)))).toEqual([0, 5.9]);
	});

	it('knows of new sound nearby also when that was dropped', () => {
		const queue = new AudioQueue();
		const span = pictures(10, 16);
		queue.add(sound(1, 0, 6));
		queue.dropPast(span);
		expect(queue.isWithin(15 * SECOND, span)).toBe(true);
		expect(queue.isWithin(5 * SECOND, span)).toBe(false);

		// Nothing new came since then.
		queue.take(span);
		expect(queue.isWithin(15 * SECOND, pictures(16, 22))).toBe(false);
	});

	it.each([
		['higher', 8],
		['lower', 6]
	])('tells when the only sound of the right time has a %s number', (_what, discontinuity) => {
		const queue = new AudioQueue();
		const span = pictures(0, 6, 0, 7);
		queue.add(sound(1, 0, 6, { discontinuity }));
		expect(queue.isMisnumbered(span)).toBe(true);

		queue.add(sound(2, 0, 6, { discontinuity: 7 }));
		expect(queue.isMisnumbered(span)).toBe(false);
		expect(queue.take(span)).toHaveLength(60);
	});

	it('does not take the sound of the next stretch for misnumbered', () => {
		const queue = new AudioQueue();
		queue.add(sound(1, 5.9, 12, { discontinuity: 8 }));

		// It begins a little before these pictures end, as the cuts are not alike.
		expect(queue.isMisnumbered(pictures(0, 6, 0, 7))).toBe(false);
		expect(queue.isMisnumbered(pictures(12, 18, 0, 7))).toBe(false);
	});

	it('holds a cut unit until its rest is there', () => {
		const queue = new AudioQueue();
		queue.add(sound(1, 0, 6, { open: true }));
		expect(queue.covers(pictures(0, 6))).toBe(true);
		expect(range(queue.take(pictures(0, 6)))).toEqual([0, 5.8]);

		queue.add(sound(2, 6, 12, { lead: new Uint8Array(376) }));
		queue.add(sound(3, 12, 18));
		const units = queue.take(pictures(6, 12));
		expect(range(units)).toEqual([5.9, 11.9]);
		expect(units[0].packets).toHaveLength(188 + 376);
	});

	it('sends a cut unit as it is when the segment after it is lost', () => {
		const queue = new AudioQueue();
		queue.add(sound(1, 0, 6, { open: true }));
		queue.add(sound(3, 12, 18, { lead: new Uint8Array(376) }));

		const units = queue.take(pictures(0, 6));
		expect(range(units)).toEqual([0, 5.9]);
		expect(units.at(-1)?.packets).toHaveLength(188);
	});

	it('puts a segment in front that is loaded after a later one', () => {
		const queue = new AudioQueue();
		queue.add(sound(8, 6, 12));
		queue.add(sound(7, 0, 6));

		expect(range(queue.take(pictures(0, 12)))).toEqual([0, 11.9]);
	});
});
