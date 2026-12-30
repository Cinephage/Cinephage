/**
 * Generated MPEG-TS and packed audio segments, and a strict reader for what
 * comes out. Shares no code with the server, so an error there shows here.
 */

const PACKET_BYTES = 188;
const NULL_PID = 0x1fff;
const CLOCK_RANGE = 2 ** 33;
/** 1024 samples of 48 kHz, in ticks of 90 kHz */
export const AAC_FRAME_TICKS = 1920;
const ADTS_48_KHZ = 3;

/** The last counter of each PID, for segments that follow each other */
export type PacketCounters = Map<number, number>;

export interface TsStreamFixture {
	type: number;
	pid: number;
	descriptors?: number[];
}

export interface VideoSegmentFixture {
	/** When the first picture is shown, which is where packagers let the sound begin */
	time: number;
	/** How much earlier pictures are decoded, as those with B-frames are */
	reorderTicks: number;
	frames: number;
	frameTicks: number;
	frameBytes: number;
	pid: number;
	pmtPid: number;
	/** What the tables list beside the pictures */
	otherStreams: TsStreamFixture[];
	counters: PacketCounters;
}

export function createVideoSegment(overrides: Partial<VideoSegmentFixture> = {}): Uint8Array {
	const { time, reorderTicks, frames, frameTicks, frameBytes, pid, pmtPid, otherStreams } = {
		time: 0,
		reorderTicks: 7200,
		frames: 25,
		frameTicks: 3600,
		frameBytes: 300,
		pid: 0x100,
		pmtPid: 0x1000,
		otherStreams: [],
		...overrides
	};
	const counters: PacketCounters = overrides.counters ?? new Map();
	const parts = [tables(pmtPid, pid, [{ type: 0x1b, pid }, ...otherStreams], counters)];
	for (let index = 0; index < frames; index++) {
		const presented = time + index * frameTicks;
		const picture = Buffer.alloc(frameBytes, 0x55);
		picture.writeUInt32BE(index);
		parts.push(
			packets(
				pid,
				pes(0xe0, picture, presented, presented - reorderTicks),
				counters,
				presented - 60_000
			)
		);
	}
	return new Uint8Array(Buffer.concat(parts));
}

export interface AudioSegmentFixture {
	/** Time of the first frame */
	time: number;
	/** Number of the first frame; each one carries its number */
	first: number;
	frames: number;
	framesPerUnit: number;
	stream: TsStreamFixture;
	counters: PacketCounters;
}

/** Sound in a transport stream of its own, with its own clock reference. */
export function createAudioSegment(overrides: Partial<AudioSegmentFixture> = {}): Uint8Array {
	const { time, first, frames, framesPerUnit, stream, counters } = {
		time: 0,
		first: 0,
		frames: 48,
		framesPerUnit: 4,
		stream: { type: 0x0f, pid: 0x100 },
		counters: new Map(),
		...overrides
	};
	const parts = [tables(0x1000, stream.pid, [stream], counters)];
	for (let index = 0; index < frames; index += framesPerUnit) {
		const count = Math.min(framesPerUnit, frames - index);
		const unitTime = time + index * AAC_FRAME_TICKS;
		const data = Buffer.concat(aacFrames(first + index, count));
		parts.push(packets(stream.pid, pes(0xc0, data, unitTime), counters, unitTime - 9000));
	}
	return new Uint8Array(Buffer.concat(parts));
}

/** Bare AAC frames after an ID3 tag with their time. */
export function createPackedAudioSegment(
	overrides: Partial<Pick<AudioSegmentFixture, 'time' | 'first' | 'frames'>> = {}
): Uint8Array {
	const { time, first, frames } = { time: 0, first: 0, frames: 48, ...overrides };
	const stamp = Buffer.alloc(8);
	stamp.writeBigUInt64BE(BigInt(onClock(time)));
	const owner = Buffer.from('com.apple.streaming.transportStreamTimestamp\0');
	const frame = Buffer.concat([
		Buffer.from('PRIV'),
		Buffer.from([0, 0, 0, owner.length + 8, 0, 0]),
		owner,
		stamp
	]);
	const tag = Buffer.concat([Buffer.from('ID3'), Buffer.from([4, 0, 0, 0, 0, 0, frame.length])]);
	return new Uint8Array(Buffer.concat([tag, frame, ...aacFrames(first, frames)]));
}

/** ADTS frames that carry their number, and each a different size. */
function aacFrames(first: number, count: number): Buffer[] {
	return Array.from({ length: count }, (_, index) => {
		const number = first + index;
		const bytes = 170 + (number % 7) * 20;
		const frame = Buffer.alloc(bytes, 0xaa);
		frame.set([0xff, 0xf1, 0x40 | (ADTS_48_KHZ << 2), 0x80 | (bytes >> 11)]);
		frame.set([(bytes >> 3) & 0xff, ((bytes & 7) << 5) | 0x1f, 0xfc], 4);
		frame.writeUInt32BE(number, 7);
		return frame;
	});
}

/** The numbers of the AAC frames in some data; throws when one is damaged. */
export function aacFrameNumbers(data: Uint8Array): number[] {
	const buffer = Buffer.from(data);
	const numbers: number[] = [];
	for (let offset = 0; offset < buffer.length;) {
		const number = buffer.readUInt32BE(offset + 7);
		const [expected] = aacFrames(number, 1);
		if (!buffer.subarray(offset, offset + expected.length).equals(expected)) {
			throw new Error(`AAC frame ${number} is damaged`);
		}
		numbers.push(number);
		offset += expected.length;
	}
	return numbers;
}

function onClock(time: number): number {
	return ((time % CLOCK_RANGE) + CLOCK_RANGE) % CLOCK_RANGE;
}

function pes(streamId: number, data: Buffer, presented: number, decoded?: number): Buffer {
	const times = decoded === undefined ? [presented] : [presented, decoded];
	const header = Buffer.concat(
		times.map((time, index) => {
			const prefix = times.length === 1 ? 2n : index === 0 ? 3n : 1n;
			const ticks = BigInt(onClock(time));
			const field =
				(prefix << 36n) |
				((ticks >> 30n) << 33n) |
				(1n << 32n) |
				(((ticks >> 15n) & 0x7fffn) << 17n) |
				(1n << 16n) |
				((ticks & 0x7fffn) << 1n) |
				1n;
			return Buffer.from(field.toString(16).padStart(10, '0'), 'hex');
		})
	);
	const length = 3 + header.length + data.length;
	const flags = times.length === 1 ? 0x80 : 0xc0;
	const isVideo = streamId >= 0xe0;
	const size = isVideo ? [0, 0] : [length >> 8, length & 0xff];
	return Buffer.concat([
		Buffer.from([0, 0, 1, streamId, ...size, 0x80, flags, header.length]),
		header,
		data
	]);
}

function packets(pid: number, data: Buffer, counters: PacketCounters, clock?: number): Buffer {
	const parts: Buffer[] = [];
	for (let offset = 0; offset < data.length;) {
		const isFirst = offset === 0;
		const reference = isFirst && clock !== undefined ? clockField(clock) : null;
		const room = 184 - (reference ? 2 + reference.length : 0);
		const body = data.subarray(offset, offset + room);
		offset += body.length;
		const spare = 184 - body.length;
		const field = Buffer.alloc(spare, 0xff);
		if (spare > 0) field[0] = spare - 1;
		if (spare > 1) field[1] = reference ? 0x10 : 0;
		reference?.copy(field, 2);
		const counter = ((counters.get(pid) ?? 15) + 1) % 16;
		counters.set(pid, counter);
		const header = [0x47, (isFirst ? 0x40 : 0) | (pid >> 8), pid & 0xff];
		parts.push(Buffer.from([...header, (spare > 0 ? 0x30 : 0x10) | counter]), field, body);
	}
	return Buffer.concat(parts);
}

function clockField(time: number): Buffer {
	const field = (BigInt(onClock(time)) << 15n) | (0x3fn << 9n);
	return Buffer.from(field.toString(16).padStart(12, '0'), 'hex');
}

function tables(
	pmtPid: number,
	pcrPid: number,
	streams: TsStreamFixture[],
	counters: PacketCounters,
	program = 1
): Buffer {
	const pat = table(0, [program >> 8, program & 0xff, 0xe0 | (pmtPid >> 8), pmtPid & 0xff]);
	const entries = streams.flatMap(({ type, pid, descriptors = [] }) => [
		...[type, 0xe0 | (pid >> 8), pid & 0xff],
		...[0xf0 | (descriptors.length >> 8), descriptors.length & 0xff, ...descriptors]
	]);
	const body = [0xe0 | (pcrPid >> 8), pcrPid & 0xff, 0xf0, 0, ...entries];
	const pmt = table(2, body, program);
	return Buffer.concat([tablePackets(0, pat, counters), tablePackets(pmtPid, pmt, counters)]);
}

function tablePackets(pid: number, section: Buffer, counters: PacketCounters): Buffer {
	const bytes = Math.ceil((section.length + 1) / 184) * 184;
	const padded = Buffer.concat([Buffer.from([0]), section, Buffer.alloc(bytes, 0xff)]);
	return packets(pid, padded.subarray(0, bytes), counters);
}

/** @param extension - The program number in a program map */
function table(id: number, body: number[], extension = 1): Buffer {
	const length = body.length + 9;
	const head = [id, 0xb0 | (length >> 8), length & 0xff];
	head.push(extension >> 8, extension & 0xff, 0xc1, 0, 0);
	const section = Buffer.from([...head, ...body, 0, 0, 0, 0]);
	section.writeUInt32BE(crcOf(section.subarray(0, -4)), section.length - 4);
	return section;
}

/** Bit by bit, as the standard draws it; 0 over a table and its CRC. */
function crcOf(data: Uint8Array): number {
	let register = 0xffffffffn;
	for (const byte of data) {
		for (let bit = 7; bit >= 0; bit--) {
			const out = (register >> 31n) ^ BigInt((byte >> bit) & 1);
			register = ((register << 1n) & 0xffffffffn) ^ (out ? 0x04c11db7n : 0n);
		}
	}
	return Number(register);
}

export interface ReadTable {
	version: number;
	pcrPid: number;
	streams: Required<TsStreamFixture>[];
}

export interface ReadUnit {
	pid: number;
	presented: number;
	decoded: number;
	data: Uint8Array;
}

export interface ReadStream {
	/** The program map tables, in order */
	tables: ReadTable[];
	/** The PES packets, in the order in which they start */
	units: ReadUnit[];
	/** The PIDs that carry a clock reference */
	clockPids: Set<number>;
}

/**
 * Read a transport stream. Throws on a packet out of step, a gap in the counters
 * of a PID, a table with a wrong CRC, and a PES packet of the wrong length.
 */
export function readTransportStream(data: Uint8Array): ReadStream {
	if (data.length % PACKET_BYTES !== 0) throw new Error('Not a whole number of packets');
	const buffer = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
	const counters: PacketCounters = new Map();
	const payloads: { pid: number; parts: Buffer[] }[] = [];
	const open = new Map<number, Buffer[]>();
	const clockPids = new Set<number>();

	for (let at = 0; at < buffer.length; at += PACKET_BYTES) {
		const packet = buffer.subarray(at, at + PACKET_BYTES);
		if (packet[0] !== 0x47) throw new Error(`No packet at ${at}`);
		const pid = packet.readUInt16BE(1) & 0x1fff;
		const hasField = (packet[3] & 0x20) !== 0;
		if (hasField && packet[4] > 0 && packet[5] & 0x10) clockPids.add(pid);
		if (!(packet[3] & 0x10) || pid === NULL_PID) continue;

		const counter = packet[3] & 0x0f;
		const last = counters.get(pid);
		if (last !== undefined && counter !== (last + 1) % 16) {
			throw new Error(`PID ${pid} goes from counter ${last} to ${counter}`);
		}
		counters.set(pid, counter);

		if (packet[1] & 0x40) {
			const parts: Buffer[] = [];
			open.set(pid, parts);
			payloads.push({ pid, parts });
		}
		open.get(pid)?.push(packet.subarray(hasField ? 5 + packet[4] : 4));
	}

	const pmtPids = new Set<number>();
	const result: ReadStream = { tables: [], units: [], clockPids };
	for (const { pid, parts } of payloads) {
		const payload = Buffer.concat(parts);
		if (pid === 0) pmtPids.add(readTable(payload).readUInt16BE(10) & 0x1fff);
		else if (pmtPids.has(pid)) result.tables.push(readProgramMap(readTable(payload)));
		else if (pid >= 0x20) result.units.push(readUnit(pid, payload));
	}
	return result;
}

function readTable(payload: Buffer): Buffer {
	const section = payload.subarray(1 + payload[0]);
	const whole = section.subarray(0, 3 + (section.readUInt16BE(1) & 0x0fff));
	if (crcOf(whole) !== 0) throw new Error('A table has a wrong CRC');
	return whole;
}

function readProgramMap(section: Buffer): ReadTable {
	const streams: Required<TsStreamFixture>[] = [];
	for (let at = 12 + (section.readUInt16BE(10) & 0x0fff); at < section.length - 4;) {
		const length = section.readUInt16BE(at + 3) & 0x0fff;
		streams.push({
			type: section[at],
			pid: section.readUInt16BE(at + 1) & 0x1fff,
			descriptors: [...section.subarray(at + 5, at + 5 + length)]
		});
		at += 5 + length;
	}
	const pcrPid = section.readUInt16BE(8) & 0x1fff;
	return { version: (section[5] >> 1) & 0x1f, pcrPid, streams };
}

function readUnit(pid: number, payload: Buffer): ReadUnit {
	if (payload.readUIntBE(0, 3) !== 1) throw new Error(`PID ${pid} has no PES packet`);
	const length = payload.readUInt16BE(4);
	if (length !== 0 && length + 6 !== payload.length) {
		throw new Error(`A PES packet of PID ${pid} has ${payload.length} bytes, not ${length + 6}`);
	}
	const timeAt = (offset: number) => {
		const bits = payload.readUIntBE(offset, 5).toString(2).padStart(40, '0');
		if (bits[7] + bits[23] + bits[39] !== '111') throw new Error('A time has no marker bits');
		return Number.parseInt(bits.slice(4, 7) + bits.slice(8, 23) + bits.slice(24, 39), 2);
	};
	const presented = timeAt(9);
	return {
		pid,
		presented,
		decoded: payload[7] & 0x40 ? timeAt(14) : presented,
		data: payload.subarray(9 + payload[8])
	};
}

/** The stream types of the fixtures that carry pictures */
const PICTURE_TYPES = [0x01, 0x02, 0x1b, 0x24];
/** The stream types of the fixtures that carry sound */
const SOUND_TYPES = [0x03, 0x04, 0x06, 0x0f, 0x81];
/** Sent with the stream id of private data, which subtitles have as well */
const AC3 = 0x81;

export interface ProgramSegmentFixture {
	/** Decoding time of the first picture */
	time: number;
	frames: number;
	pmtPid: number;
	/** A stream of its own when no listed stream has this PID; 0x1fff for no clock */
	pcrPid: number;
	program: number;
	/** In the order of the program map table */
	streams: TsStreamFixture[];
	/** PIDs with packets that no table names */
	unlisted: number[];
	counters: PacketCounters;
}

/**
 * A segment of a muxer with a layout of its own: every listed stream has one PES
 * packet for each picture, whatever it carries.
 */
export function createProgramSegment(overrides: Partial<ProgramSegmentFixture> = {}): Uint8Array {
	const { time, frames, pmtPid, streams, unlisted, counters, program, ...rest } = {
		program: 1,
		time: 0,
		frames: 5,
		pmtPid: 0x20,
		streams: [
			{ type: 0x1b, pid: 0x50 },
			{ type: 0x0f, pid: 0x101 }
		],
		unlisted: [],
		counters: new Map(),
		...overrides
	};
	const pcrPid =
		rest.pcrPid ?? streams.find(({ type }) => PICTURE_TYPES.includes(type))?.pid ?? streams[0].pid;
	const parts = [tables(pmtPid, pcrPid, streams, counters, program)];
	for (let index = 0; index < frames; index++) {
		const decoded = time + index * 3600;
		if (pcrPid !== NULL_PID && !streams.some(({ pid }) => pid === pcrPid)) {
			parts.push(clockPacket(pcrPid, decoded - 45_000, counters));
		}
		for (const { type, pid } of streams) {
			const clock = pid === pcrPid ? decoded - 45_000 : undefined;
			let unit: Buffer;
			if (PICTURE_TYPES.includes(type)) {
				const picture = Buffer.alloc(300, 0x55);
				picture.writeUInt32BE(index);
				unit = pes(0xe0, picture, decoded + 7200, decoded);
			} else if (SOUND_TYPES.includes(type)) {
				unit = pes(type === AC3 ? 0xbd : 0xc0, Buffer.concat(aacFrames(index, 1)), decoded);
			} else {
				unit = pes(0xfc, Buffer.from(`data ${index}`), decoded);
			}
			parts.push(packets(pid, unit, counters, clock));
		}
		for (const pid of unlisted) {
			parts.push(packets(pid, pes(0xfc, Buffer.from('unlisted'), decoded), counters));
		}
	}
	return new Uint8Array(Buffer.concat(parts));
}

/** A packet with a clock reference and no payload; its counter stands still. */
export function clockPacket(pid: number, time: number, counters: PacketCounters): Buffer {
	const packet = Buffer.alloc(PACKET_BYTES, 0xff);
	packet.set([0x47, pid >> 8, pid & 0xff, 0x20 | (counters.get(pid) ?? 0), 183, 0x10]);
	clockField(time).copy(packet, 6);
	return packet;
}

/** The packets of a table with a right CRC, of whatever kind. */
export function createTablePackets(
	pid: number,
	tableId: number,
	body: number[],
	counters: PacketCounters = new Map()
): Buffer {
	return tablePackets(pid, table(tableId, body), counters);
}

export interface ReadClock {
	pid: number;
	/** In ticks of 90 kHz */
	time: number;
	/** In parts of a tick: 300 make one */
	extension: number;
}

/** The clock references of a transport stream, in order. */
export function readClocks(data: Uint8Array): ReadClock[] {
	const clocks: ReadClock[] = [];
	for (let at = 0; at < data.length; at += PACKET_BYTES) {
		const packet = Buffer.from(data.subarray(at, at + PACKET_BYTES));
		if (!(packet[3] & 0x20) || packet[4] < 7 || !(packet[5] & 0x10)) continue;
		const field = BigInt(`0x${packet.toString('hex', 6, 12)}`);
		clocks.push({
			pid: packet.readUInt16BE(1) & 0x1fff,
			time: Number(field >> 15n),
			extension: Number(field & 0x1ffn)
		});
	}
	return clocks;
}
