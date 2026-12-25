/**
 * Matroska Cues → video keyframe times (metadata only, no demux pass).
 *
 * A remux copies the video bitstream, so ffmpeg's HLS muxer can only cut at
 * source keyframes. To serve a VOD playlist whose EXTINF lengths match those
 * cuts, the segment plan needs every keyframe time up front. For MKV files the
 * Cues index already lists them; reading it is a handful of seeks and takes
 * milliseconds even for a 2 h movie (an ffprobe packet scan takes ~10 s).
 *
 * Only the layout ffmpeg/mkvmerge write is handled: EBML header, Segment,
 * Info (TimestampScale, Duration), Tracks (first video TrackType=1), and the
 * Cues table at the end of the file. When anything does not parse the caller
 * falls back to a full keyframe probe - a null here never becomes a guess.
 */

import { open, type FileHandle } from 'node:fs/promises';

const ID_EBML = 0x1a45dfa3;
const ID_SEEK_HEAD = 0x114d9b74;
const ID_SEEK = 0x4dbb;
const ID_SEEK_ID = 0x53ab;
const ID_SEEK_POSITION = 0x53ac;
const ID_SEGMENT = 0x18538067;
const ID_INFO = 0x1549a966;
const ID_TRACKS = 0x1654ae6b;
const ID_CUES = 0x1c53bb6b;
const ID_CLUSTER = 0x1f43b675;
const ID_TRACK_ENTRY = 0xae;
const ID_TRACK_NUMBER = 0xd7;
const ID_TRACK_TYPE = 0x83;
const ID_TIMESTAMP_SCALE = 0x2ad7b1;
const ID_DURATION = 0x4489;
const ID_CUE_POINT = 0xbb;
const ID_CUE_TIME = 0xb3;
const ID_CUE_TRACK_POSITIONS = 0xb7;
const ID_CUE_TRACK = 0xf7;

const CUE_MAX_BYTES = 16 * 1024 * 1024;

export interface MkvCueData {
	/** Video keyframe timestamps in seconds of file time, ascending. */
	keyframesSec: number[];
	/** Container duration in seconds (Info Duration × TimestampScale). */
	durationSec: number;
}

interface ElementHeader {
	id: number;
	/** Content size; null = unknown size (only Segment/Cluster may use it). */
	size: number | null;
	headerLen: number;
}

export function elementHeader(buf: Buffer, pos: number): ElementHeader | null {
	if (pos < 0 || pos >= buf.length) return null;
	const first = buf[pos];
	if (first === 0) return null;
	let idLen = 1;
	let idMask = 0x80;
	while (idLen <= 4 && (first & idMask) === 0) {
		idLen += 1;
		idMask >>= 1;
	}
	if (idLen > 4 || pos + idLen >= buf.length) return null;
	let id = 0;
	for (let i = 0; i < idLen; i += 1) id = id * 256 + buf[pos + i];

	const sizeFirst = buf[pos + idLen];
	if (sizeFirst === 0) return null;
	let sizeLen = 1;
	let sizeMask = 0x80;
	while (sizeLen <= 8 && (sizeFirst & sizeMask) === 0) {
		sizeLen += 1;
		sizeMask >>= 1;
	}
	if (sizeLen > 8 || pos + idLen + sizeLen > buf.length) return null;

	let size = sizeFirst & (sizeMask - 1);
	let allOnes = size === sizeMask - 1;
	for (let i = 1; i < sizeLen; i += 1) {
		const byte = buf[pos + idLen + i];
		size = size * 256 + byte;
		if (byte !== 0xff) allOnes = false;
	}
	return { id, size: allOnes ? null : size, headerLen: idLen + sizeLen };
}

export function readUint(buf: Buffer, start: number, len: number): number {
	let value = 0;
	for (let i = 0; i < len; i += 1) value = value * 256 + buf[start + i];
	return value;
}

function readFloat(buf: Buffer, start: number, len: number): number {
	if (len === 4) return buf.readFloatBE(start);
	if (len === 8) return buf.readDoubleBE(start);
	return Number.NaN;
}

interface Child {
	id: number;
	data: Buffer;
}

/** Iterate direct children of an EBML master element buffer. */
export function* children(buf: Buffer): Generator<Child> {
	let pos = 0;
	while (pos < buf.length) {
		const header = elementHeader(buf, pos);
		if (!header || header.size === null) return;
		const dataStart = pos + header.headerLen;
		const dataEnd = dataStart + header.size;
		if (dataEnd > buf.length) return;
		yield { id: header.id, data: buf.subarray(dataStart, dataEnd) };
		pos = dataEnd;
	}
}

interface InfoResult {
	timestampScale: number;
	durationRaw: number | null;
}

export function parseInfo(buf: Buffer): InfoResult {
	let timestampScale: number | null = null;
	let durationRaw: number | null = null;
	for (const child of children(buf)) {
		if (child.id === ID_TIMESTAMP_SCALE) {
			timestampScale = readUint(child.data, 0, child.data.length);
		} else if (child.id === ID_DURATION) {
			const value = readFloat(child.data, 0, child.data.length);
			if (Number.isFinite(value)) durationRaw = value;
		}
	}
	return {
		timestampScale: timestampScale && timestampScale > 0 ? timestampScale : 1_000_000,
		durationRaw
	};
}

function parseVideoTrackNumber(buf: Buffer): number | null {
	for (const entry of children(buf)) {
		if (entry.id !== ID_TRACK_ENTRY) continue;
		let number: number | null = null;
		let type: number | null = null;
		for (const field of children(entry.data)) {
			if (field.id === ID_TRACK_NUMBER) number = readUint(field.data, 0, field.data.length);
			else if (field.id === ID_TRACK_TYPE) type = readUint(field.data, 0, field.data.length);
		}
		if (type === 1 && number !== null) return number;
	}
	return null;
}

/** SeekHead → positions of Info/Tracks/Cues relative to segment data start. */
function parseSeekHead(buf: Buffer): Map<number, number> {
	const positions = new Map<number, number>();
	for (const seek of children(buf)) {
		if (seek.id !== ID_SEEK) continue;
		let targetId: number | null = null;
		let targetPos: number | null = null;
		for (const field of children(seek.data)) {
			if (field.id === ID_SEEK_ID) {
				targetId = readUint(field.data, 0, field.data.length);
			} else if (field.id === ID_SEEK_POSITION) {
				targetPos = readUint(field.data, 0, field.data.length);
			}
		}
		if (targetId !== null && targetPos !== null) positions.set(targetId, targetPos);
	}
	return positions;
}

function parseCues(buf: Buffer, videoTrack: number, timestampScale: number): number[] {
	const cueTimesUs: number[] = [];
	for (const point of children(buf)) {
		if (point.id !== ID_CUE_POINT) continue;
		let cueTime: number | null = null;
		let matchesVideo = false;
		for (const field of children(point.data)) {
			if (field.id === ID_CUE_TIME) {
				cueTime = readUint(field.data, 0, field.data.length);
			} else if (field.id === ID_CUE_TRACK_POSITIONS) {
				for (const position of children(field.data)) {
					if (position.id === ID_CUE_TRACK) {
						if (readUint(position.data, 0, position.data.length) === videoTrack) {
							matchesVideo = true;
						}
					}
				}
			}
		}
		if (cueTime !== null && matchesVideo) cueTimesUs.push((cueTime * timestampScale) / 1000);
	}
	cueTimesUs.sort((a, b) => a - b);
	return cueTimesUs;
}

/** Parse a whole MKV buffer that starts at byte 0 of the file. */
export function parseMkvCues(file: Buffer): MkvCueData | null {
	if (file.length < 16) return null;
	const first = elementHeader(file, 0);
	if (!first || first.id !== ID_EBML || first.size === null) return null;

	let pos = first.headerLen + first.size;
	let segment: { start: number; end: number } | null = null;
	while (pos + 8 <= file.length) {
		const header = elementHeader(file, pos);
		if (!header) return null;
		if (header.id === ID_SEGMENT) {
			const start = pos + header.headerLen;
			const end = header.size === null ? file.length : Math.min(file.length, start + header.size);
			segment = { start, end };
			break;
		}
		if (header.size === null) return null;
		pos = pos + header.headerLen + header.size;
	}
	if (!segment) return null;

	let info: InfoResult | null = null;
	let videoTrack: number | null = null;
	let cuesBuffer: Buffer | null = null;

	pos = segment.start;
	while (pos + 8 <= segment.end) {
		const header = elementHeader(file.subarray(pos, Math.min(file.length, pos + 16)), 0);
		if (!header) return null;
		const dataStart = pos + header.headerLen;
		if (header.id === ID_INFO || header.id === ID_TRACKS || header.id === ID_CUES) {
			if (
				header.size === null ||
				header.size > CUE_MAX_BYTES ||
				dataStart + header.size > file.length
			) {
				return null;
			}
			const data = file.subarray(dataStart, dataStart + header.size);
			if (header.id === ID_INFO) info = parseInfo(data);
			else if (header.id === ID_TRACKS) videoTrack = parseVideoTrackNumber(data);
			else cuesBuffer = data;
			pos = dataStart + header.size;
			if (info && videoTrack !== null && cuesBuffer) break;
			continue;
		}
		if (header.id === ID_CLUSTER && header.size === null) return null;
		if (header.size === null) return null;
		pos = dataStart + header.size;
	}

	if (!info || videoTrack === null || !cuesBuffer) return null;
	const cueTimesUs = parseCues(cuesBuffer, videoTrack, info.timestampScale);
	if (cueTimesUs.length === 0) return null;
	if (info.durationRaw === null) return null;
	const scale = info.timestampScale / 1_000_000_000;
	const durationSec = info.durationRaw * scale;
	if (!(durationSec > 0)) return null;
	return {
		keyframesSec: cueTimesUs.map((us) => us / 1_000_000),
		durationSec
	};
}

export interface MkvSections {
	/** File offset cluster positions in the Cues are relative to. */
	segmentStart: number;
	info: Buffer;
	tracks: Buffer;
	cues: Buffer;
}

/** Read exactly `size` bytes at `offset`; null when the file ends before. */
export async function readFully(
	handle: FileHandle,
	offset: number,
	size: number
): Promise<Buffer | null> {
	const buf = Buffer.alloc(size);
	let filled = 0;
	while (filled < size) {
		const { bytesRead } = await handle.read(buf, filled, size - filled, offset + filled);
		if (bytesRead === 0) break;
		filled += bytesRead;
	}
	return filled === size ? buf : null;
}

/** Read just the metadata elements of an MKV file through the fd. */
export async function readMkvSections(handle: FileHandle): Promise<MkvSections | null> {
	const info = await handle.stat();
	if (info.size < 16) return null;

	const readHeaderAt = async (offset: number) => {
		const buf = Buffer.alloc(16);
		const { bytesRead } = await handle.read(buf, 0, 16, offset);
		return elementHeader(buf.subarray(0, bytesRead), 0);
	};
	const readData = (offset: number, size: number) => readFully(handle, offset, size);

	const ebml = await readHeaderAt(0);
	if (!ebml || ebml.id !== ID_EBML || ebml.size === null) return null;
	let pos = ebml.headerLen + ebml.size;
	let segmentStart = -1;
	let segmentEnd = info.size;
	while (pos + 8 <= info.size) {
		const header = await readHeaderAt(pos);
		if (!header) return null;
		if (header.id === ID_SEGMENT) {
			segmentStart = pos + header.headerLen;
			segmentEnd =
				header.size === null ? info.size : Math.min(info.size, segmentStart + header.size);
			break;
		}
		if (header.size === null) return null;
		pos = pos + header.headerLen + header.size;
	}
	if (segmentStart < 0) return null;

	let infoData: Buffer | null = null;
	let tracksData: Buffer | null = null;
	let cuesData: Buffer | null = null;

	const readElementAt = async (
		absoluteOffset: number,
		expectedId: number
	): Promise<Buffer | null> => {
		const header = await readHeaderAt(absoluteOffset);
		if (!header || header.id !== expectedId || header.size === null) return null;
		if (header.size > CUE_MAX_BYTES) return null;
		const dataStart = absoluteOffset + header.headerLen;
		if (dataStart + header.size > info.size) return null;
		return await readData(dataStart, header.size);
	};

	// Fast path: SeekHead points straight at Info/Tracks/Cues (a handful of
	// seeks instead of walking every Cluster, which matters on HDD storage).
	try {
		const seekHeadHeader = await readHeaderAt(segmentStart);
		if (seekHeadHeader && seekHeadHeader.id === ID_SEEK_HEAD && seekHeadHeader.size !== null) {
			const seekStart = segmentStart + seekHeadHeader.headerLen;
			const seekData = await readData(seekStart, Math.min(seekHeadHeader.size, CUE_MAX_BYTES));
			if (seekData) {
				const positions = parseSeekHead(seekData);
				const infoPos = positions.get(ID_INFO);
				const tracksPos = positions.get(ID_TRACKS);
				const cuesPos = positions.get(ID_CUES);
				if (infoPos !== undefined && tracksPos !== undefined && cuesPos !== undefined) {
					infoData = await readElementAt(segmentStart + infoPos, ID_INFO);
					tracksData = await readElementAt(segmentStart + tracksPos, ID_TRACKS);
					cuesData = await readElementAt(segmentStart + cuesPos, ID_CUES);
				}
			}
		}
	} catch {
		infoData = null;
		tracksData = null;
		cuesData = null;
	}

	if (!infoData || !tracksData || !cuesData) {
		infoData = null;
		tracksData = null;
		cuesData = null;
		pos = segmentStart;
		while (pos + 8 <= segmentEnd) {
			const header = await readHeaderAt(pos);
			if (!header) return null;
			const dataStart = pos + header.headerLen;
			if (header.id === ID_INFO || header.id === ID_TRACKS || header.id === ID_CUES) {
				if (
					header.size === null ||
					header.size > CUE_MAX_BYTES ||
					dataStart + header.size > info.size
				) {
					return null;
				}
				const data = await readData(dataStart, header.size);
				if (!data) return null;
				if (header.id === ID_INFO) infoData = data;
				else if (header.id === ID_TRACKS) tracksData = data;
				else cuesData = data;
				pos = dataStart + header.size;
				if (infoData && tracksData && cuesData) break;
				continue;
			}
			if (header.size === null) return null;
			pos = dataStart + header.size;
		}
	}

	if (!infoData || !tracksData || !cuesData) return null;
	return { segmentStart, info: infoData, tracks: tracksData, cues: cuesData };
}

/** Video keyframe times of an MKV file; null when its index cannot be used. */
export async function readMkvCueData(filePath: string): Promise<MkvCueData | null> {
	if (!filePath.toLowerCase().endsWith('.mkv')) return null;
	let handle: FileHandle | null = null;
	try {
		handle = await open(filePath, 'r');
		const sections = await readMkvSections(handle);
		if (!sections) return null;
		const parsedInfo = parseInfo(sections.info);
		const videoTrack = parseVideoTrackNumber(sections.tracks);
		if (videoTrack === null || parsedInfo.durationRaw === null) return null;
		const cueTimesUs = parseCues(sections.cues, videoTrack, parsedInfo.timestampScale);
		if (cueTimesUs.length === 0) return null;
		const scale = parsedInfo.timestampScale / 1_000_000_000;
		const durationSec = parsedInfo.durationRaw * scale;
		if (!(durationSec > 0)) return null;
		return {
			keyframesSec: cueTimesUs.map((us) => us / 1_000_000),
			durationSec
		};
	} catch {
		return null;
	} finally {
		await handle?.close().catch(() => undefined);
	}
}
