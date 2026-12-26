/**
 * Segments of an HLS rendition that holds only sound, cut into pieces that can
 * be put between the pictures of another transport stream.
 *
 * Such a segment is either a transport stream itself or "packed audio" (RFC
 * 8216, 3.4): bare ADTS frames after an ID3 tag that tells when they start.
 */

import { unwrapCamoSegment } from './camo-unwrap.js';
import {
	addTicks,
	audioPes,
	concatBytes,
	isAudio,
	pesToPackets,
	readPesTimes,
	readProgram,
	removeClockReference,
	ticksBetween,
	TICKS_PER_SECOND,
	TS_PACKET_BYTES,
	tsPackets,
	type StreamFormat
} from './mpeg-ts.js';

/** One PES packet, as TS packets that still need their PID and counters */
export interface AudioUnit {
	/** Presentation time of its first sample, in ticks of 90 kHz */
	time: number;
	packets: Uint8Array;
}

export interface AudioSegment {
	format: StreamFormat;
	/** In the order of their times; never empty */
	units: AudioUnit[];
	/** Where the sound ends */
	end: number;
	/** The rest of a PES packet that the segment before began */
	lead: Uint8Array;
	/** The last unit goes on in the next segment */
	open: boolean;
}

const TIMESTAMP_OWNER = 'com.apple.streaming.transportStreamTimestamp\0';
const ADTS_AAC: StreamFormat = { type: 0x0f, descriptors: new Uint8Array(0) };
const ADTS_SAMPLE_RATES = [
	96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350
];
const ADTS_HEADER_BYTES = 7;
const ADTS_CRC_BYTES = 2;
const SAMPLES_PER_BLOCK = 1024;
/** How many frames go into one PES packet: up to 16 TS packets, up to 0.1 s */
const MAX_UNIT_BYTES = 2930;
const MAX_UNIT_TICKS = TICKS_PER_SECOND / 10;
/** Far more than segments have; a million tiny frames would keep the server busy */
const MAX_SEGMENT_TICKS = 5 * 60 * TICKS_PER_SECOND;

/** @throws When the segment holds no sound that a transport stream can carry. */
export function readAudioSegment(data: Uint8Array): AudioSegment {
	let tagBytes = 0;
	while (id3BytesAt(data, tagBytes) > 0) tagBytes += id3BytesAt(data, tagBytes);
	if (tagBytes > 0 || adtsFrameAt(data, 0)) return readPackedAudio(data, tagBytes);
	return readTsAudio(unwrapCamoSegment(data).data);
}

function readTsAudio(data: Uint8Array): AudioSegment {
	const stream = readProgram(data)?.streams.find(isAudio);
	if (!stream) throw new Error('The sound segment lists no sound');

	const lead: Uint8Array[] = [];
	const units: { time: number; packets: Uint8Array[] }[] = [];
	/** What is still to come of the PES packet, as far as its header tells */
	let missingBytes = 0;
	for (const packet of tsPackets(data)) {
		const end = packet.offset + TS_PACKET_BYTES;
		if (packet.pid !== stream.pid || packet.payload === end) continue;
		const bytes = data.slice(packet.offset, end);
		removeClockReference(bytes);

		const times = packet.starts ? readPesTimes(data, packet) : null;
		if (times) {
			units.push({ time: times.presented, packets: [] });
			const length = (data[packet.payload + 4] << 8) | data[packet.payload + 5];
			missingBytes = length === 0 ? 0 : length + 6;
		}
		missingBytes -= end - packet.payload;
		(units.at(-1)?.packets ?? lead).push(bytes);
	}
	if (units.length === 0) throw new Error('The sound segment has no time stamps');

	const last = units[units.length - 1].time;
	const before = units.at(-2)?.time ?? last;
	return {
		format: { type: stream.type, descriptors: stream.descriptors },
		units: units.map(({ time, packets }) => ({ time, packets: concatBytes(packets) })),
		end: addTicks(last, Math.max(ticksBetween(before, last), 0)),
		lead: concatBytes(lead),
		open: missingBytes > 0
	};
}

function readPackedAudio(data: Uint8Array, tagBytes: number): AudioSegment {
	const start = readTimestampTag(data.subarray(0, tagBytes));
	if (start === null) throw new Error('The packed sound segment has no time stamp');
	// Bytes that look like a frame turn up in any compressed sound, such as AC-3 or MP3.
	if (!adtsFrameAt(data, tagBytes)) throw new Error('The packed sound segment holds no AAC');

	const units: AudioUnit[] = [];
	/** Since the start of the segment, so that nothing is rounded twice */
	let ticks = 0;
	let unitTicks = 0;
	let frames: Uint8Array[] = [];
	let frameBytes = 0;
	const endUnit = () => {
		if (frames.length > 0) {
			const pes = audioPes(addTicks(start, Math.round(unitTicks)), concatBytes(frames));
			units.push({ time: addTicks(start, Math.round(unitTicks)), packets: pesToPackets(pes) });
		}
		unitTicks = ticks;
		frames = [];
		frameBytes = 0;
	};

	let offset = tagBytes;
	let inStep = true;
	while (offset < data.length) {
		const frame = adtsFrameAt(data, offset);
		inStep = frame !== null && (inStep || endsAtFrame(data, offset + frame.bytes));
		if (!frame || !inStep) {
			offset++;
			continue;
		}
		if (frameBytes + frame.bytes > MAX_UNIT_BYTES || ticks - unitTicks >= MAX_UNIT_TICKS) {
			endUnit();
		}
		frames.push(data.subarray(offset, offset + frame.bytes));
		frameBytes += frame.bytes;
		ticks += frame.ticks;
		offset += frame.bytes;
		if (ticks > MAX_SEGMENT_TICKS) throw new Error('The packed sound segment is too long');
	}
	endUnit();

	return {
		format: ADTS_AAC,
		units,
		end: addTicks(start, Math.round(ticks)),
		lead: new Uint8Array(0),
		open: false
	};
}

/** The whole ADTS frame at an offset, if there is one. */
function adtsFrameAt(data: Uint8Array, at: number): { bytes: number; ticks: number } | null {
	if (at + ADTS_HEADER_BYTES > data.length || !isAdtsSync(data, at)) return null;
	const sampleRate = ADTS_SAMPLE_RATES[(data[at + 2] >> 2) & 0x0f];
	const bytes = ((data[at + 3] & 0x03) << 11) | (data[at + 4] << 3) | (data[at + 5] >> 5);
	const headerBytes = ADTS_HEADER_BYTES + (data[at + 1] & 0x01 ? 0 : ADTS_CRC_BYTES);
	if (!sampleRate || bytes <= headerBytes || at + bytes > data.length) return null;
	const samples = SAMPLES_PER_BLOCK * ((data[at + 6] & 0x03) + 1);
	return { bytes, ticks: (samples * TICKS_PER_SECOND) / sampleRate };
}

/** Whether another frame follows, or nothing at all. */
function endsAtFrame(data: Uint8Array, at: number): boolean {
	return at === data.length || isAdtsSync(data, at);
}

function isAdtsSync(data: Uint8Array, at: number): boolean {
	return data[at] === 0xff && (data[at + 1] & 0xf6) === 0xf0;
}

/** The size of the ID3 tag at an offset; 0 when there is none. */
function id3BytesAt(data: Uint8Array, at: number): number {
	if (at + 10 > data.length) return 0;
	if (data[at] !== 0x49 || data[at + 1] !== 0x44 || data[at + 2] !== 0x33) return 0;
	const [flags, ...size] = data.subarray(at + 5, at + 10);
	const body = size.reduce((bytes, seven) => bytes * 128 + (seven & 0x7f), 0);
	return Math.min(10 + body + (flags & 0x10 ? 10 : 0), data.length - at);
}

/** The time of the first sample, which stands after the name of its owner. */
function readTimestampTag(tag: Uint8Array): number | null {
	const bytes = Buffer.from(tag.buffer, tag.byteOffset, tag.byteLength);
	const owner = bytes.indexOf(TIMESTAMP_OWNER, 0, 'latin1');
	const at = owner + TIMESTAMP_OWNER.length;
	if (owner === -1 || at + 8 > bytes.length) return null;
	return (bytes.readUInt32BE(at) & 1) * 2 ** 32 + bytes.readUInt32BE(at + 4);
}
