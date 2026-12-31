import { describe, expect, it } from 'vitest';
import {
	clockPacket,
	createAudioSegment,
	createVideoSegment,
	readClocks,
	readTransportStream
} from '../../../../test/fixtures/mpeg-ts.js';
import {
	audioPes,
	clockReferenceAt,
	isAudio,
	moveClockReference,
	moveTime,
	numberPackets,
	pesTimesAt,
	pesToPackets,
	readPesTimes,
	readProgram,
	readSection,
	readTime,
	removeClockReference,
	tableToPackets,
	ticksBetween,
	tsPackets,
	withStream
} from './mpeg-ts';

const bytes = (hex: string) => new Uint8Array(Buffer.from(hex.replaceAll(' ', ''), 'hex'));
const hex = (data: Uint8Array) => Buffer.from(data).toString('hex');
const noDescriptors = new Uint8Array(0);

describe('ticksBetween', () => {
	it('goes on where the clock starts again at 0', () => {
		expect(ticksBetween(2 ** 33 - 100, 50)).toBe(150);
		expect(ticksBetween(50, 2 ** 33 - 100)).toBe(-150);
		expect(ticksBetween(1000, 1000)).toBe(0);
	});
});

describe('program tables', () => {
	it('adds a stream as other muxers write it', () => {
		// H.264 alone, and H.264 with AAC
		const video = bytes('02b012 0001 c1 0000 e100 f000 1b e100 f000 15bd4d56');
		const both = bytes('02b017 0001 c1 0000 e100 f000 1b e100 f000 0f e101 f000 2f44b99b');

		const table = withStream(video, { type: 0x0f, pid: 0x101, descriptors: noDescriptors }, 0);
		expect(hex(table)).toBe(hex(both));
	});

	it('writes and reads a table that takes several packets', () => {
		const descriptors = new Uint8Array(400).fill(7);
		const video = bytes('02b012 0001 c1 0000 e100 f000 1b e100 f000 15bd4d56');
		const table = withStream(video, { type: 0x06, pid: 0x1ffe, descriptors }, 5);
		const packets = tableToPackets(table);

		expect(numberPackets(packets, 0x1000, 14)).toBe(1);
		const [first, ...rest] = tsPackets(packets);
		expect(rest).toHaveLength(2);
		expect(first).toMatchObject({ pid: 0x1000, starts: true });
		expect(readSection(packets, first)).toEqual(table);
		expect(readSection(packets.subarray(0, 376), first)).toBeNull();
	});

	it('lists the streams of a segment', () => {
		const segment = createVideoSegment({
			otherStreams: [{ type: 0x15, pid: 0x102, descriptors: [5, 1, 9] }]
		});

		expect(readProgram(segment)).toEqual({
			number: 1,
			pmtPid: 0x1000,
			pcrPid: 0x100,
			streams: [
				{ type: 0x1b, pid: 0x100, descriptors: noDescriptors },
				{ type: 0x15, pid: 0x102, descriptors: Uint8Array.of(5, 1, 9) }
			]
		});
		expect(readProgram(segment.subarray(376))).toBeNull();
	});

	it.each([
		['AAC', 0x0f, '', true],
		['AC-3 of DVB, after a language', 0x06, '0a0464657500 6a0100', true],
		['teletext', 0x06, '560564657508 00', false],
		['private data without a descriptor', 0x06, '', false],
		['DTS', 0x8a, '', true],
		['registered Opus', 0x06, '05044f707573 7f0101', true],
		['registered HEVC', 0x06, '050448455643', false],
		['H.264', 0x1b, '', false]
	])('tells whether %s is sound', (_what, type, descriptors, expected) => {
		expect(isAudio({ type, descriptors: bytes(descriptors) })).toBe(expected);
	});
});

describe('PES packets', () => {
	it('reads both times of a picture', () => {
		const segment = createVideoSegment({ time: 3600, frames: 1 });
		const [, , picture] = tsPackets(segment);

		expect(readPesTimes(segment, picture)).toEqual({ decoded: 2 ** 33 - 3600, presented: 3600 });
	});

	it.each([1, 2, 153, 154, 155, 169, 170, 171, 2930])('wraps %i bytes in whole packets', (size) => {
		const frames = Uint8Array.from({ length: size }, (_, index) => index);
		const time = 2 ** 32 + 2 ** 30 + 900_001;
		const packets = pesToPackets(audioPes(time, frames));
		const segment = createVideoSegment({ frames: 0, otherStreams: [{ type: 0x0f, pid: 0x101 }] });

		numberPackets(packets, 0x101, 3);
		const { units } = readTransportStream(Buffer.concat([segment, packets]));
		expect(units).toHaveLength(1);
		expect(units[0]).toMatchObject({ pid: 0x101, presented: time });
		expect(Buffer.compare(units[0].data, frames)).toBe(0);
	});

	it('takes out the clock reference and nothing else', () => {
		const segment = createAudioSegment({ frames: 2, framesPerUnit: 1 });
		const before = readTransportStream(segment);
		for (const { offset } of tsPackets(segment)) {
			removeClockReference(segment.subarray(offset, offset + 188));
		}

		const after = readTransportStream(segment);
		expect(before.clockPids).toEqual(new Set([0x100]));
		expect(after).toEqual({ ...before, clockPids: new Set() });
	});

	it('takes out the original clock reference with it', () => {
		const field = [...[0x47, 0, 0, 0x30, 16, 0x5a], ...Array(6).fill(1), ...Array(6).fill(2)];
		// Three more bytes stay: the countdown to a splice, and stuffing
		const packet = Uint8Array.from([...field, 9, 0xff, 0xff, ...Array(167).fill(3)]);
		removeClockReference(packet);

		expect([...packet.subarray(4, 21)]).toEqual([16, 0x42, 9, ...Array(14).fill(0xff)]);
		expect(packet.subarray(21).every((byte) => byte === 3)).toBe(true);
	});
});

describe('tsPackets', () => {
	const segment = createVideoSegment({ frames: 3 });
	const pidsOf = (data: Uint8Array) => [...tsPackets(data)].map(({ pid }) => pid);

	it.each([
		['with the start of a packet in them', new Uint8Array(50).fill(0x47, 1)],
		['longer than a packet', new Uint8Array(500)]
	])('passes over stray bytes %s', (_what, stray) => {
		const at = 188 * 4;
		const broken = Buffer.concat([segment.subarray(0, at), stray, segment.subarray(at)]);

		expect(pidsOf(segment).length).toBeGreaterThan(5);
		expect(pidsOf(broken)).toEqual(pidsOf(segment));
	});

	it('leaves out a packet that is cut', () => {
		expect(pidsOf(segment.subarray(0, 300))).toHaveLength(1);
		expect(pidsOf(new Uint8Array(1000))).toEqual([]);
	});
});

describe('moving times', () => {
	const values = [
		0,
		1,
		2 ** 15 - 1,
		2 ** 30 - 1,
		2 ** 31 + 5,
		2 ** 32 + 2 ** 22 + 129,
		2 ** 33 - 1
	];

	it.each(values)('turns 0 into %i and back, and keeps the other bits', (time) => {
		for (const other of ['210001 0001', '1e0000 0000']) {
			const data = Buffer.concat([Buffer.from([0xff]), bytes(other), Buffer.from([0xff])]);
			const start = readTime(data, 1);
			const before = hex(data);
			moveTime(data, [1, 2, 3, 4, 5], time);
			expect(readTime(data, 1)).toBe((start + time) % 2 ** 33);
			moveTime(data, [1, 2, 3, 4, 5], 2 ** 33 - time);
			expect(hex(data)).toBe(before);
		}
	});

	it.each(values)('moves a clock reference of 0 to %i', (time) => {
		const packet = clockPacket(0x100, 0, new Map());
		const before = hex(packet);
		moveClockReference(packet, clockReferenceAt(packet, 0)!, time);
		expect(readClocks(packet)).toEqual([{ pid: 0x100, time, extension: 0 }]);
		moveClockReference(packet, 6, 2 ** 33 - time);
		expect(hex(packet)).toBe(before);
	});
});

describe('pesTimesAt', () => {
	const times = '21 0001 0001 11 0001 0001';

	it.each([
		['a PTS', `000001 e0 0000 80 80 05 ${times}`, [9]],
		['a PTS and a DTS', `000001 e0 0000 80 c0 0a ${times}`, [9, 14]],
		['no times', `000001 e0 0000 80 00 05 ${times}`, []],
		['the value that is not allowed', `000001 e0 0000 80 40 0a ${times}`, []],
		['a header too short for its PTS', `000001 e0 0000 80 80 04 ${times}`, []],
		['a header too short for its DTS', `000001 e0 0000 80 c0 09 ${times}`, []],
		['a table', '00 02b012 0001 c1 0000 e100 f000 1b e100', []],
		['the start of a table', '00 02', []],
		['a start that is cut', '000001', null],
		['a header that is cut before its size', '000001 e0 0000 80 80', null],
		['a header that is cut in its DTS', '000001 e0 0000 80 c0 0a 21 0001 0001 11 0001 00', null],
		['a PTS that is just complete', '000001 e0 0000 80 80 05 21 0001 0001', [9]]
	])('finds %s', (_what, header, expected) => {
		expect(pesTimesAt(bytes(header))).toEqual(expected);
	});

	it.each(['bc', 'be', 'bf', 'f0', 'f1', 'f2', 'f8', 'ff'])(
		'finds nothing after the stream id %s, which has bare data',
		(id) => {
			expect(pesTimesAt(bytes(`000001 ${id} 0000 80 80 05 ${times}`))).toEqual([]);
		}
	);
});
