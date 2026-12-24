import { gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import {
	AAC_FRAME_TICKS,
	aacFrameNumbers,
	createAudioSegment,
	createPackedAudioSegment,
	createVideoSegment,
	readTransportStream
} from '../../../../test/fixtures/mpeg-ts.js';
import { readAudioSegment, type AudioUnit } from './audio-segment';
import { concatBytes, numberPackets, ticksBetween } from './mpeg-ts';

/** Bytes as in any compressed sound, the same in each run */
function noise(length: number, seed: number): Uint8Array {
	let state = seed;
	return Uint8Array.from({ length }, () => {
		state ^= state << 13;
		state ^= state >>> 17;
		state ^= state << 5;
		return state & 0xff;
	});
}
/** The tag at the start of packed audio */
const tag = (time = 0) => createPackedAudioSegment({ time, frames: 0 });

/** What the units hold, read as a stream of their own. */
function read(units: AudioUnit[]) {
	const packets = concatBytes(units.map((unit) => unit.packets));
	numberPackets(packets, 0x101, 0);
	return readTransportStream(packets).units;
}
const frameNumbers = (units: AudioUnit[]) =>
	read(units).flatMap(({ data }) => aacFrameNumbers(data));
const count = (first: number, length: number) => Array.from({ length }, (_, at) => first + at);

describe('readAudioSegment', () => {
	it('cuts a transport stream into its PES packets', () => {
		const segment = readAudioSegment(createAudioSegment({ time: 5000, first: 7, frames: 12 }));

		expect(segment).toMatchObject({ format: { type: 0x0f }, open: false });
		expect(segment.units.map(({ time }) => time)).toEqual([5000, 12_680, 20_360]);
		expect(segment.end).toBe(5000 + 12 * AAC_FRAME_TICKS);
		expect(frameNumbers(segment.units)).toEqual(count(7, 12));
	});

	it('keeps the descriptors that tell AC-3 from other private data', () => {
		const stream = { type: 0x06, pid: 0x44, descriptors: [0x6a, 1, 0] };
		const segment = readAudioSegment(createAudioSegment({ stream }));

		expect(segment.format).toEqual({ type: 0x06, descriptors: Uint8Array.of(0x6a, 1, 0) });
	});

	it('tells when the last PES packet goes on in the next segment', () => {
		const whole = createAudioSegment({ frames: 8 });
		const cut = whole.slice(0, -188);
		const next = createAudioSegment({ time: 50_000, frames: 4 });
		const tables = 2 * 188;
		const withRest = concatBytes([next.subarray(0, tables), whole.slice(-188), next.slice(tables)]);

		expect(readAudioSegment(cut)).toMatchObject({ open: true });
		const segment = readAudioSegment(withRest);
		expect(segment).toMatchObject({ open: false });
		expect(segment.lead).toHaveLength(188);
		expect(segment.units.map(({ time }) => time)).toEqual([50_000]);
	});

	it('gives packed audio the time of its tag', () => {
		const time = 2 ** 33 - 3 * AAC_FRAME_TICKS;
		const segment = readAudioSegment(createPackedAudioSegment({ time, first: 40, frames: 300 }));

		expect(segment).toMatchObject({ format: { type: 0x0f }, open: false });
		expect(frameNumbers(segment.units)).toEqual(count(40, 300));
		expect(segment.end).toBe(297 * AAC_FRAME_TICKS);
		// Each unit starts when the frames before it are over.
		for (const { presented, data } of read(segment.units)) {
			const [first] = aacFrameNumbers(data);
			expect(ticksBetween(time, presented)).toBe((first - 40) * AAC_FRAME_TICKS);
		}
		expect(Math.max(...segment.units.map(({ packets }) => packets.length))).toBeLessThan(17 * 188);
	});

	it('does not add up rounding errors over the frames of 44.1 kHz', () => {
		const data = createPackedAudioSegment({ frames: 430 });
		for (let at = 63 + 10; at < data.length;) {
			const bytes = ((data[at + 3] & 3) << 11) | (data[at + 4] << 3) | (data[at + 5] >> 5);
			data[at + 2] = 0x50;
			at += bytes;
		}

		expect(readAudioSegment(data).end).toBe(Math.round((430 * 1024 * 90_000) / 44_100));
	});

	it('counts all the blocks of a frame', () => {
		const data = createPackedAudioSegment({ frames: 1 });
		data[tag().length + 6] |= 3;

		expect(readAudioSegment(data).end).toBe(4 * AAC_FRAME_TICKS);
	});

	it('reads packed audio after several tags', () => {
		const title = Buffer.from('ID3\x04\0\0\0\0\x01\x02' + 'x'.repeat(130), 'latin1');
		const data = concatBytes([title, createPackedAudioSegment({ time: 700, frames: 9 })]);

		const { units } = readAudioSegment(data);
		expect(units[0].time).toBe(700);
		expect(frameNumbers(units)).toEqual(count(0, 9));
	});

	it('finds the next real frame after damaged bytes', () => {
		const frames = createPackedAudioSegment({ frames: 20 });
		// Bytes that look like a frame of 256 bytes, with no other after it
		const lookalike = Uint8Array.of(0xff, 0xf1, 0x4c, 0x80, 0x20, 0x1f, 0xfc);
		const damage = concatBytes([noise(300, 5), lookalike, noise(700, 6)]);
		const more = createPackedAudioSegment({ first: 20, frames: 20 }).subarray(tag().length);

		const { units } = readAudioSegment(concatBytes([frames, damage, more]));
		expect(frameNumbers(units)).toEqual(count(0, 40));
	});

	it('keeps the first frame when the damage comes right after it', () => {
		const first = createPackedAudioSegment({ frames: 1 });
		const more = createPackedAudioSegment({ first: 1, frames: 20 }).subarray(tag().length);

		const { units } = readAudioSegment(concatBytes([first, noise(300, 5), more]));
		expect(frameNumbers(units)).toEqual(count(0, 21));
	});

	it('takes the camouflage off sound as off pictures', () => {
		const data = createAudioSegment({ time: 5000, first: 7, frames: 12 });
		const hidden = concatBytes([Buffer.from('TIKTITSGZ'), gzipSync(data)]);

		expect(frameNumbers(readAudioSegment(hidden).units)).toEqual(count(7, 12));
	});

	it.each([
		['AC-3', [0x0b, 0x77], 1536],
		['E-AC-3', [0x0b, 0x77], 768],
		['MP3', [0xff, 0xfb, 0x94, 0x00], 384]
	])('refuses packed %s, though parts of it look like AAC', (_what, header, size) => {
		for (let seed = 1; seed <= 20; seed++) {
			const frames = count(0, 180).map((index) => {
				const frame = noise(size, seed * 1000 + index);
				frame.set(header);
				return frame;
			});
			expect(() => readAudioSegment(concatBytes([tag(), ...frames]))).toThrow('no AAC');
		}
	});

	it('refuses hours of sound in one segment', () => {
		const tiny = Uint8Array.of(0xff, 0xf1, 0x4c, 0x80, 0x01, 0x1f, 0xfc, 1);
		const minutes = (length: number) =>
			readAudioSegment(concatBytes([tag(), ...count(0, length * 2800).map(() => tiny)]));

		expect(minutes(4).units.length).toBeGreaterThan(1000);
		expect(() => minutes(6)).toThrow('too long');
	});

	it('refuses frames that hold nothing', () => {
		const empty = Uint8Array.of(0xff, 0xf1, 0x4c, 0x80, 0x00, 0xff, 0xfc);
		const withCrc = Uint8Array.of(0xff, 0xf0, 0x4c, 0x80, 0x01, 0x3f, 0xfc, 0, 0);
		for (const frame of [empty, withCrc]) {
			const data = concatBytes([tag(), ...count(0, 50).map(() => frame)]);
			expect(() => readAudioSegment(data)).toThrow('no AAC');
		}
	});

	it.each([
		['packed audio without a time', createPackedAudioSegment().slice(73), 'no time stamp'],
		['a tag without sound', createPackedAudioSegment({ frames: 0 }), 'no AAC'],
		['pictures', createVideoSegment(), 'lists no sound'],
		['a page', new Uint8Array(Buffer.from('<html>not found</html>')), 'Unrecognized'],
		['fMP4', new Uint8Array(Buffer.from('\0\0\0\x18stypmsdh\0\0\0\0', 'latin1')), 'Unrecognized']
	])('refuses %s', (_what, data, message) => {
		expect(() => readAudioSegment(data)).toThrow(message);
	});
});
