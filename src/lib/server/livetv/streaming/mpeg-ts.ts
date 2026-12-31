/**
 * The parts of MPEG-TS (ISO/IEC 13818-1) that are needed to add a stream to a
 * transport stream: packets, the program tables, and the times in PES headers.
 */

export const TS_PACKET_BYTES = 188;
export const TICKS_PER_SECOND = 90_000;

const TS_SYNC_BYTE = 0x47;
const PAT_PID = 0;
const PAT_TABLE_ID = 0;
const PMT_TABLE_ID = 2;
const CRC_BYTES = 4;
/** Time stamps have 33 bits: they start again at 0 every 26.5 hours. */
const CLOCK_RANGE = 2 ** 33;

const VIDEO_TYPES = new Set([0x01, 0x02, 0x10, 0x1b, 0x24, 0x33, 0x42, 0xd1, 0xea]);
// MPEG audio, AAC (ADTS and LATM), AC-3, E-AC-3 and DTS
const AUDIO_TYPES = new Set([0x03, 0x04, 0x0f, 0x11, 0x81, 0x87, 0x8a]);
const PRIVATE_DATA_TYPE = 0x06;
const REGISTRATION_DESCRIPTOR = 0x05;
const AUDIO_REGISTRATIONS = new Set(['AC-3', 'EAC3', 'DTS1', 'DTS2', 'DTS3', 'Opus']);
// How DVB marks AC-3, E-AC-3, DTS and AAC in private data
const AUDIO_DESCRIPTORS = new Set([0x6a, 0x7a, 0x7b, 0x7c]);
/** The same, by the names that registrations use */
const CODEC_DESCRIPTORS = new Map([
	[0x6a, 'AC-3'],
	[0x7a, 'EAC3'],
	[0x7b, 'DTS'],
	[0x7c, 'AAC']
]);

export interface TsPacket {
	/** Where the packet starts */
	offset: number;
	pid: number;
	/** A PES packet or a table starts in it */
	starts: boolean;
	/** Where its payload starts; the end of the packet when it has none */
	payload: number;
}

export interface StreamFormat {
	/** `stream_type` of the program map table */
	type: number;
	descriptors: Uint8Array;
}

export interface ElementaryStream extends StreamFormat {
	pid: number;
}

export interface Program {
	/** `program_number`: several programs can have their tables on one PID */
	number: number;
	pmtPid: number;
	/** The stream that carries the clock */
	pcrPid: number;
	streams: ElementaryStream[];
}

/** How far `time` lies after `reference`; negative when before. */
export function ticksBetween(reference: number, time: number): number {
	const ticks = (((time - reference) % CLOCK_RANGE) + CLOCK_RANGE) % CLOCK_RANGE;
	return ticks < CLOCK_RANGE / 2 ? ticks : ticks - CLOCK_RANGE;
}

export function addTicks(time: number, ticks: number): number {
	return (time + ticks + CLOCK_RANGE) % CLOCK_RANGE;
}

export function concatBytes(parts: Uint8Array[]): Uint8Array {
	const result = new Uint8Array(parts.reduce((bytes, part) => bytes + part.length, 0));
	let offset = 0;
	for (const part of parts) {
		result.set(part, offset);
		offset += part.length;
	}
	return result;
}

/** The whole packets from `offset` on. Stray bytes between them are passed over. */
export function* tsPackets(data: Uint8Array, offset = 0): Generator<TsPacket> {
	for (; offset + TS_PACKET_BYTES <= data.length; offset += TS_PACKET_BYTES) {
		if (data[offset] !== TS_SYNC_BYTE) {
			offset = nextPacket(data, offset);
			if (offset + TS_PACKET_BYTES > data.length) return;
		}
		const control = data[offset + 3];
		const header = control & 0x20 ? 5 + data[offset + 4] : 4;
		yield {
			offset,
			pid: ((data[offset + 1] & 0x1f) << 8) | data[offset + 2],
			starts: (data[offset + 1] & 0x40) !== 0,
			payload: offset + (control & 0x10 ? Math.min(header, TS_PACKET_BYTES) : TS_PACKET_BYTES)
		};
	}
}

/** Where packets start again: any byte can look like the start of one, but not three in step. */
function nextPacket(data: Uint8Array, from: number): number {
	const isStart = (at: number) => at >= data.length || data[at] === TS_SYNC_BYTE;
	for (let at = from; at < data.length; at++) {
		if (isStart(at) && isStart(at + TS_PACKET_BYTES) && isStart(at + 2 * TS_PACKET_BYTES))
			return at;
	}
	return data.length;
}

/** The table that starts in a packet, its CRC included; null when it is cut or damaged. */
export function readSection(data: Uint8Array, first: TsPacket): Uint8Array | null {
	const section = cutSection(data, first);
	// The CRC over a table with its own CRC is 0.
	return section && crc32(section) === 0 ? section : null;
}

/** The same without a look at the CRC: null when the table is cut. */
export function cutSection(data: Uint8Array, first: TsPacket): Uint8Array | null {
	const end = first.offset + TS_PACKET_BYTES;
	let bytes = data.subarray(Math.min(first.payload + 1 + data[first.payload], end), end);
	const isWhole = () => bytes.length >= 3 && bytes.length >= sectionBytes(bytes);
	if (!isWhole()) {
		for (const packet of tsPackets(data, end)) {
			if (packet.pid !== first.pid) continue;
			if (packet.starts) break;
			const rest = data.subarray(packet.payload, packet.offset + TS_PACKET_BYTES);
			bytes = concatBytes([bytes, rest]);
			if (isWhole()) break;
		}
	}
	return isWhole() ? bytes.subarray(0, sectionBytes(bytes)) : null;
}

function sectionBytes(section: Uint8Array): number {
	return 3 + (((section[1] & 0x0f) << 8) | section[2]);
}

/** The first program that a stream describes. */
export function readProgram(data: Uint8Array): Program | null {
	let pmtPid: number | null = null;
	for (const packet of tsPackets(data)) {
		if (!packet.starts || (packet.pid !== PAT_PID && packet.pid !== pmtPid)) continue;
		const section = readSection(data, packet);
		if (!section) continue;
		if (packet.pid === PAT_PID) {
			if (section[0] === PAT_TABLE_ID) pmtPid ??= firstPmtPid(section);
		} else if (isProgramMap(section)) {
			return {
				number: programNumber(section),
				pmtPid: packet.pid,
				pcrPid: ((section[8] & 0x1f) << 8) | section[9],
				streams: programStreams(section)
			};
		}
	}
	return null;
}

function firstPmtPid(pat: Uint8Array): number | null {
	for (let at = 8; at + 4 <= pat.length - CRC_BYTES; at += 4) {
		const programNumber = (pat[at] << 8) | pat[at + 1];
		// Number 0 names the network table.
		if (programNumber !== 0) return ((pat[at + 2] & 0x1f) << 8) | pat[at + 3];
	}
	return null;
}

export function isProgramMap(section: Uint8Array): boolean {
	return section[0] === PMT_TABLE_ID && section.length >= 12 + CRC_BYTES;
}

export function programNumber(pmt: Uint8Array): number {
	return (pmt[3] << 8) | pmt[4];
}

function programStreams(pmt: Uint8Array): ElementaryStream[] {
	const streams: ElementaryStream[] = [];
	const end = pmt.length - CRC_BYTES;
	let at = 12 + (((pmt[10] & 0x0f) << 8) | pmt[11]);
	while (at + 5 <= end) {
		const descriptorsEnd = at + 5 + (((pmt[at + 3] & 0x0f) << 8) | pmt[at + 4]);
		streams.push({
			type: pmt[at],
			pid: ((pmt[at + 1] & 0x1f) << 8) | pmt[at + 2],
			descriptors: pmt.slice(at + 5, Math.min(descriptorsEnd, end))
		});
		at = descriptorsEnd;
	}
	return streams;
}

export function isVideo({ type }: StreamFormat): boolean {
	return VIDEO_TYPES.has(type);
}

export function isAudio({ type, descriptors }: StreamFormat): boolean {
	if (type !== PRIVATE_DATA_TYPE) return AUDIO_TYPES.has(type);
	for (let at = 0; at + 2 <= descriptors.length; at += 2 + descriptors[at + 1]) {
		if (AUDIO_DESCRIPTORS.has(descriptors[at])) return true;
		if (descriptors[at] !== REGISTRATION_DESCRIPTOR) continue;
		if (AUDIO_REGISTRATIONS.has(String.fromCharCode(...descriptors.subarray(at + 2, at + 6)))) {
			return true;
		}
	}
	return false;
}

/** A program map table with one more stream in it. */
export function withStream(
	pmt: Uint8Array,
	{ type, pid, descriptors }: ElementaryStream,
	version: number
): Uint8Array {
	const entry = [type, 0xe0 | (pid >> 8), pid & 0xff, 0xf0 | (descriptors.length >> 8)];
	const table = concatBytes([
		pmt.subarray(0, pmt.length - CRC_BYTES),
		Uint8Array.of(...entry, descriptors.length & 0xff),
		descriptors,
		new Uint8Array(CRC_BYTES)
	]);
	const length = table.length - 3;
	table[1] = (table[1] & 0xf0) | (length >> 8);
	table[2] = length & 0xff;
	table[5] = (table[5] & 0xc1) | (version << 1);
	const crc = crc32(table.subarray(0, table.length - CRC_BYTES));
	new DataView(table.buffer).setUint32(table.length - CRC_BYTES, crc);
	return table;
}

export function tableVersion(section: Uint8Array): number {
	return (section[5] >> 1) & 0x1f;
}

/** The CRC of the program tables. */
export function crc32(data: Uint8Array): number {
	let crc = 0xffffffff;
	for (const byte of data) {
		crc ^= byte << 24;
		for (let bit = 0; bit < 8; bit++) crc = crc & 0x80000000 ? (crc << 1) ^ 0x04c11db7 : crc << 1;
	}
	return crc >>> 0;
}

/** Packets for a table; their PID and counters are set by `numberPackets`. */
export function tableToPackets(section: Uint8Array): Uint8Array {
	const bodyBytes = TS_PACKET_BYTES - 4;
	const count = Math.ceil((section.length + 1) / bodyBytes);
	const packets = new Uint8Array(count * TS_PACKET_BYTES).fill(0xff);
	for (let index = 0; index < count; index++) {
		const offset = index * TS_PACKET_BYTES;
		packets.set([TS_SYNC_BYTE, index === 0 ? 0x40 : 0, 0, 0x10], offset);
		// The table starts right after the pointer to it.
		if (index === 0) packets[offset + 4] = 0;
		const from = index === 0 ? 0 : index * bodyBytes - 1;
		const to = (index + 1) * bodyBytes - 1;
		packets.set(section.subarray(from, to), offset + (index === 0 ? 5 : 4));
	}
	return packets;
}

/** Packets for a PES packet; their PID and counters are set by `numberPackets`. */
export function pesToPackets(pes: Uint8Array): Uint8Array {
	const bodyBytes = TS_PACKET_BYTES - 4;
	const count = Math.ceil(pes.length / bodyBytes);
	const packets = new Uint8Array(count * TS_PACKET_BYTES);
	for (let index = 0; index < count; index++) {
		const offset = index * TS_PACKET_BYTES;
		const body = pes.subarray(index * bodyBytes, (index + 1) * bodyBytes);
		const spare = bodyBytes - body.length;
		packets.set([TS_SYNC_BYTE, index === 0 ? 0x40 : 0, 0, spare > 0 ? 0x30 : 0x10], offset);
		if (spare > 0) {
			// An adaptation field fills the last packet: its length, flags, and stuffing.
			packets.fill(0xff, offset + 4, offset + 4 + spare);
			packets[offset + 4] = spare - 1;
			if (spare > 1) packets[offset + 5] = 0;
		}
		packets.set(body, offset + 4 + spare);
	}
	return packets;
}

/**
 * Give packets with payload their PID, and counters that follow the last ones.
 *
 * @returns The counter for the next packet
 */
export function numberPackets(packets: Uint8Array, pid: number, counter: number): number {
	for (let offset = 0; offset < packets.length; offset += TS_PACKET_BYTES) {
		packets[offset + 1] = (packets[offset + 1] & 0xe0) | (pid >> 8);
		packets[offset + 2] = pid & 0xff;
		packets[offset + 3] = (packets[offset + 3] & 0xf0) | counter;
		counter = (counter + 1) & 0x0f;
	}
	return counter;
}

/** Take the clock references out of a packet: a program has one clock. */
export function removeClockReference(packet: Uint8Array): void {
	if (!(packet[3] & 0x20)) return;
	const end = 5 + packet[4];
	// PCR and OPCR, six bytes each
	const bytes = (packet[5] & 0x10 ? 6 : 0) + (packet[5] & 0x08 ? 6 : 0);
	if (bytes === 0 || end < 6 + bytes) return;
	packet[5] &= ~0x18;
	packet.copyWithin(6, 6 + bytes, end);
	packet.fill(0xff, end - bytes, end);
}

/** The times in the PES header that starts in a packet; null when it has none. */
export function readPesTimes(
	data: Uint8Array,
	{ payload, offset }: TsPacket
): { presented: number; decoded: number } | null {
	const header = data.subarray(payload, offset + TS_PACKET_BYTES);
	if (header.length < 14 || header[0] !== 0 || header[1] !== 0 || header[2] !== 1) return null;
	const present = header[7] >> 6;
	if (present < 2) return null;
	const presented = readTime(header, 9);
	const decoded = present === 3 && header.length >= 19 ? readTime(header, 14) : presented;
	return { presented, decoded };
}

/** The five bytes of a PTS or DTS */
export function readTime(data: Uint8Array, at: number): number {
	return (
		((data[at] >> 1) & 0x07) * 2 ** 30 +
		((data[at + 1] << 22) | ((data[at + 2] >> 1) << 15) | (data[at + 3] << 7) | (data[at + 4] >> 1))
	);
}

/** A PES packet of audio that starts at a time. */
export function audioPes(time: number, frames: Uint8Array): Uint8Array {
	const pes = new Uint8Array(14 + frames.length);
	const length = frames.length + 8;
	const high = Math.floor(time / 2 ** 30);
	pes.set([
		...[0, 0, 1, 0xc0, length >> 8, length & 0xff],
		// Starts with a frame, has a presentation time, five more header bytes
		...[0x84, 0x80, 5],
		0x21 | (high << 1),
		(time >>> 22) & 0xff,
		((time >>> 14) & 0xfe) | 1,
		(time >>> 7) & 0xff,
		((time << 1) & 0xfe) | 1
	]);
	pes.set(frames, 14);
	return pes;
}

export interface ProgramTables {
	program: Program;
	/** The program association section that names the program */
	pat: Uint8Array;
	/** The program map section of the program */
	pmt: Uint8Array;
}

/** The first program that a stream describes, with the two sections that do. */
export function readProgramTables(data: Uint8Array): ProgramTables | null {
	const program = readProgram(data);
	if (!program) return null;
	for (const [pat, offset] of sectionsOn(data, PAT_PID)) {
		if (pat[0] !== PAT_TABLE_ID || firstPmtPid(pat) === null) continue;
		// As `readProgram` does, pass over maps that stand before the association.
		for (const [pmt] of sectionsOn(data, program.pmtPid, offset)) {
			if (isProgramMap(pmt)) return { program, pat, pmt };
		}
		break;
	}
	return null;
}

/** Tables that differ, on one PID; a stream with more of them is not looked through */
const MAX_DIFFERENT_SECTIONS = 8;

/**
 * What the tables of a stream say about a program, each table that differs from
 * the others once: its program maps on the PID of the given one, that one among
 * them, and the PIDs on which the program associations put its map.
 *
 * null says that this is not all: a later association no longer names the
 * program, or a PID has too many different tables, whatever they say.
 */
export function* programTables(
	data: Uint8Array,
	{ number, pmtPid }: Program
): Generator<Program | Pick<Program, 'pmtPid'> | null> {
	let isNamed = false;
	for (const found of differentSections(data, [PAT_PID, pmtPid])) {
		if (!found) {
			yield null;
			return;
		}
		const [pid, section] = found;
		if (pid === pmtPid) {
			if (!isProgramMap(section) || programNumber(section) !== number) continue;
			const pcrPid = ((section[8] & 0x1f) << 8) | section[9];
			yield { number, pmtPid, pcrPid, streams: programStreams(section) };
			continue;
		}
		if (section[0] !== PAT_TABLE_ID) continue;
		let names = false;
		for (let at = 8; at + 4 <= section.length - CRC_BYTES; at += 4) {
			if (((section[at] << 8) | section[at + 1]) !== number) continue;
			names = isNamed = true;
			yield { pmtPid: ((section[at + 2] & 0x1f) << 8) | section[at + 3] };
		}
		// A table of one section names all the programs that there are.
		const isWhole = section[7] === 0;
		if (!names && isNamed && isWhole) yield null;
	}
}

/** The tables that start on a PID, but for cut and damaged ones, and where */
function* sectionsOn(
	data: Uint8Array,
	pid: number,
	from = 0
): Generator<[section: Uint8Array, offset: number]> {
	for (const packet of tsPackets(data, from)) {
		if (packet.pid !== pid || !packet.starts) continue;
		const section = readSection(data, packet);
		if (section) yield [section, packet.offset];
	}
}

/**
 * The tables of some PIDs, each once, but for cut and damaged ones. A segment
 * can be full of tables: one seen before is known by its bytes, without its CRC.
 * The search ends with null when a PID has more different ones than the limit:
 * every new one is compared with all before it.
 */
function* differentSections(
	data: Uint8Array,
	pids: number[]
): Generator<[pid: number, section: Uint8Array] | null> {
	const seen = new Map(pids.map((pid) => [pid, [] as Uint8Array[]]));
	for (const packet of tsPackets(data)) {
		const before = packet.starts ? seen.get(packet.pid) : undefined;
		if (!before) continue;
		const section = cutSection(data, packet);
		if (!section || before.some((other) => Buffer.compare(section, other) === 0)) continue;
		if (before.length === MAX_DIFFERENT_SECTIONS) {
			yield null;
			return;
		}
		before.push(section);
		if (crc32(section) === 0) yield [packet.pid, section];
	}
}

/**
 * The codec that the descriptors of private data name, DVB's way or by
 * registration; null for what is not sound.
 */
export function privateCodec({ descriptors }: StreamFormat): string | null {
	let registered: string | null = null;
	for (let at = 0; at + 2 <= descriptors.length; at += 2 + descriptors[at + 1]) {
		const named = CODEC_DESCRIPTORS.get(descriptors[at]);
		if (named) return named;
		if (descriptors[at] !== REGISTRATION_DESCRIPTOR) continue;
		const name = String.fromCharCode(...descriptors.subarray(at + 2, at + 6));
		if (AUDIO_REGISTRATIONS.has(name)) registered = name.startsWith('DTS') ? 'DTS' : name;
	}
	return registered;
}

/** Whether a section is a program association table. */
export function isProgramAssociation(section: Uint8Array): boolean {
	return section[0] === PAT_TABLE_ID;
}

/** The continuity counter of the packet at `offset`. */
export function continuityCounter(data: Uint8Array, offset: number): number {
	return data[offset + 3] & 0x0f;
}

/** Whether the packet at `offset` has a payload: only then does its counter go on. */
export function hasPayload(data: Uint8Array, offset: number): boolean {
	return (data[offset + 3] & 0x10) !== 0;
}

/** Whether the payload of the packet at `offset` is scrambled; its other fields never are. */
export function isScrambled(data: Uint8Array, offset: number): boolean {
	return (data[offset + 3] & 0xc0) !== 0;
}

/** Stream ids of PES packets that carry bare data, without a header that could hold times */
const BARE_STREAM_IDS = new Set([0xbc, 0xbe, 0xbf, 0xf0, 0xf1, 0xf2, 0xf8, 0xff]);

/**
 * Where the PTS stands in a PES header, and the DTS after it, if there is one.
 *
 * @param header - Its first bytes; 19 are always enough
 * @returns Nothing when it has no times or is no such header; null when more bytes
 * are needed to tell
 */
export function pesTimesAt(header: Uint8Array): number[] | null {
	if ([0, 0, 1].some((byte, at) => at < header.length && header[at] !== byte)) return [];
	if (header.length > 3 && BARE_STREAM_IDS.has(header[3])) return [];
	if (header.length < 9) return null;
	const places = [[], [], [9], [9, 14]][header[7] >> 6];
	if (header[8] < 5 * places.length) return [];
	return header.length < 9 + 5 * places.length ? null : places;
}

/**
 * Add to a PTS or DTS. Its marker bits stay.
 *
 * @param places - Of its five bytes, which can be in two packets
 */
export function moveTime(data: Uint8Array, places: number[], ticks: number): void {
	const bytes = Uint8Array.from(places, (at) => data[at]);
	const time = addTicks(readTime(bytes, 0), ticks);
	const [first, second, third, fourth, fifth] = places;
	data[first] = (data[first] & 0xf1) | (Math.floor(time / 2 ** 30) << 1);
	data[second] = (time >>> 22) & 0xff;
	data[third] = ((time >>> 14) & 0xfe) | (data[third] & 1);
	data[fourth] = (time >>> 7) & 0xff;
	data[fifth] = ((time << 1) & 0xfe) | (data[fifth] & 1);
}

/** Where the clock reference (PCR) of the packet at `offset` stands; null when it has none. */
export function clockReferenceAt(data: Uint8Array, offset: number): number | null {
	const hasField = (data[offset + 3] & 0x20) !== 0 && data[offset + 4] >= 7;
	return hasField && data[offset + 5] & 0x10 ? offset + 6 : null;
}

/** Add to a clock reference, but for its extension, which counts parts of a tick. */
export function moveClockReference(data: Uint8Array, at: number, ticks: number): void {
	const low =
		(data[at + 1] << 17) | (data[at + 2] << 9) | (data[at + 3] << 1) | (data[at + 4] >> 7);
	const time = addTicks(data[at] * 2 ** 25 + low, ticks);
	data[at] = Math.floor(time / 2 ** 25);
	data[at + 1] = (time >>> 17) & 0xff;
	data[at + 2] = (time >>> 9) & 0xff;
	data[at + 3] = (time >>> 1) & 0xff;
	data[at + 4] = (data[at + 4] & 0x7f) | ((time & 1) << 7);
}
