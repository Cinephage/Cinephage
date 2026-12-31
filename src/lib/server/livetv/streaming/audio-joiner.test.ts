import { describe, expect, it } from 'vitest';
import {
	createAudioSegment,
	createVideoSegment,
	readTransportStream,
	type PacketCounters,
	type VideoSegmentFixture
} from '../../../../test/fixtures/mpeg-ts.js';
import { AudioJoiner, readPictures } from './audio-joiner';
import { readAudioSegment } from './audio-segment';
import { concatBytes, crc32, numberPackets, tableToPackets, tsPackets } from './mpeg-ts';

const PMT_PID = 0x1000;
const SECONDS = 4 * 90_000;

/** Segments of four seconds that follow each other */
function pictures() {
	const counters: PacketCounters = new Map();
	return (index: number, more: Partial<VideoSegmentFixture> = {}) =>
		createVideoSegment({ time: index * SECONDS, frames: 100, counters, ...more });
}

function join(segment: Uint8Array, joiner = new AudioJoiner(), time = 0) {
	const { units, format } = readAudioSegment(createAudioSegment({ time, frames: 184 }));
	return joiner.join(segment, readPictures(segment)!, units, format);
}

const packetsOn = (pid: number, data: Uint8Array) =>
	[...tsPackets(data)]
		.filter((packet) => packet.pid === pid)
		.map(({ offset }) => Buffer.from(data.subarray(offset, offset + 188)));

/** Packets on some PIDs that no table lists */
function unlisted(first: number, last = first): Uint8Array {
	const packets = new Uint8Array((last - first + 1) * 188).fill(0xff);
	for (let pid = first; pid <= last; pid++) {
		packets.set([0x47, pid >> 8, pid & 0xff, 0x10], (pid - first) * 188);
	}
	return packets;
}

describe('AudioJoiner', () => {
	it('keeps away from a PID that is in use but not in the tables', () => {
		const segment = concatBytes([pictures()(0), unlisted(0x101)]);
		const output = join(segment);

		const { streams } = readTransportStream(join(pictures()(0))).tables[0];
		expect(streams.map(({ pid }) => pid)).toEqual([0x100, 0x101]);
		const program = readPictures(output)!;
		expect([...program.pids]).toContain(0x102);
		expect(packetsOn(0x101, output)).toEqual(packetsOn(0x101, segment));
		expect(packetsOn(0x102, output).length).toBeGreaterThan(40);
	});

	it('passes a segment on that has no PID left, and goes on with the next', () => {
		const picture = pictures();
		const joiner = new AudioJoiner();
		const full = concatBytes([picture(0), unlisted(0x101, 0x1ffe)]);

		expect(join(full, joiner)).toBe(full);
		const { tables, units } = readTransportStream(join(picture(1), joiner, SECONDS));
		expect(tables[0].streams.map(({ pid }) => pid)).toEqual([0x100, 0x101]);
		expect(units.filter(({ pid }) => pid === 0x101)).toHaveLength(46);
	});

	it('names the sound in every table of a segment, also after stray bytes', () => {
		const picture = pictures();
		// 0x47 starts a packet, but nothing follows in step.
		const stray = new Uint8Array(50).fill(0x47, 1);
		const segment = concatBytes([picture(0), stray, picture(1)]);
		const { units, format } = readAudioSegment(createAudioSegment({ frames: 370 }));
		const output = new AudioJoiner().join(segment, readPictures(segment)!, units, format);

		const at = Buffer.from(output).indexOf(stray);
		const parts = [output.subarray(0, at), output.subarray(at + stray.length)];
		const [head, tail] = parts.map(readTransportStream);
		expect(tail.tables).toEqual(head.tables);
		expect(head.tables[0].streams).toHaveLength(2);
		for (const { units: read } of [head, tail]) {
			expect(read.filter(({ pid }) => pid === 0x100)).toHaveLength(100);
			expect(read.filter(({ pid }) => pid === 0x101).length).toBeGreaterThan(40);
		}
	});

	it('leaves the table of another program on the same PID alone', () => {
		// Program 2 with H.264 on PID 0x200; the CRC follows.
		const other = Uint8Array.of(
			...[2, 0xb0, 18, 0, 2, 0xc1, 0, 0, 0xe2, 0, 0xf0, 0],
			...[0x1b, 0xe2, 0, 0xf0, 0, 0, 0, 0, 0]
		);
		new DataView(other.buffer).setUint32(other.length - 4, crc32(other.subarray(0, -4)));
		const otherPackets = tableToPackets(other);
		numberPackets(otherPackets, PMT_PID, 1);
		const segment = concatBytes([pictures()(0), otherPackets]);

		const [own, untouched] = readTransportStream(join(segment)).tables;
		expect(own.streams).toHaveLength(2);
		expect(untouched.streams.map(({ pid }) => pid)).toEqual([0x200]);
	});

	it('does not make a damaged table look whole', () => {
		const picture = pictures();
		const first = picture(0);
		const second = picture(1);
		const [table] = [...tsPackets(second)].filter(({ pid }) => pid === PMT_PID);
		second[table.payload + 14] ^= 0xff;
		const segment = concatBytes([first, second]);

		const output = join(segment);
		expect(packetsOn(PMT_PID, output)[1]).toEqual(packetsOn(PMT_PID, segment)[1]);
		expect(() => readTransportStream(output)).toThrow('wrong CRC');
	});

	it('counts the packets of the table on from those that went out before', () => {
		const picture = pictures();
		const before = [picture(0), picture(1), picture(2)];
		const joiner = new AudioJoiner();
		const after = [join(picture(3), joiner, 3 * SECONDS), join(picture(4), joiner, 4 * SECONDS)];

		const { tables } = readTransportStream(concatBytes([...before, ...after]));
		expect(tables.map(({ streams }) => streams.length)).toEqual([1, 1, 1, 2, 2]);
	});

	it('goes on counting when the table takes more packets than before', () => {
		const picture = pictures();
		const joiner = new AudioJoiner();
		const { units, format } = readAudioSegment(createAudioSegment({ frames: 370 }));
		const long = { ...format, descriptors: new Uint8Array(180) };
		const output = [0, 1].map((index) => {
			const segment = picture(index);
			return joiner.join(segment, readPictures(segment)!, units.splice(0, 46), long);
		});

		expect(packetsOn(PMT_PID, output[0])).toHaveLength(2);
		const { tables } = readTransportStream(concatBytes(output));
		expect(tables.map(({ streams }) => streams.length)).toEqual([2, 2]);
	});
});
