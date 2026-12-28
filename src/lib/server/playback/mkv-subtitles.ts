/**
 * Read one subtitle track of an MKV through the file's own index.
 *
 * ffmpeg has to demux the whole file to write a subtitle track out, minutes for
 * a 4K remux. mkvmerge and ffmpeg both list every subtitle block in the Cues
 * with its exact position, so the track can be fetched with one small read per
 * line instead. The result is SRT or ASS text for ffmpeg to convert, or Blu-ray
 * pictures (PGS) as a .sup file, ready to use.
 *
 * Returns null whenever anything is missing or unexpected: the caller then
 * reads the whole file, which is slow but always right.
 */

import { open, type FileHandle } from 'node:fs/promises';
import { inflateSync } from 'node:zlib';
import {
	children,
	elementHeader,
	parseInfo,
	readFully,
	readMkvSections,
	readUint
} from './mkv-cues.js';

const ID_TRACK_ENTRY = 0xae;
const ID_TRACK_NUMBER = 0xd7;
const ID_TRACK_TYPE = 0x83;
const ID_CODEC_ID = 0x86;
const ID_CODEC_PRIVATE = 0x63a2;
const ID_CONTENT_ENCODINGS = 0x6d80;
const ID_CONTENT_ENCODING = 0x6240;
const ID_CONTENT_ENCODING_TYPE = 0x5033;
const ID_CONTENT_COMPRESSION = 0x5034;
const ID_CONTENT_COMP_ALGO = 0x4254;
const ID_CONTENT_COMP_SETTINGS = 0x4255;
const ID_CUE_POINT = 0xbb;
const ID_CUE_TIME = 0xb3;
const ID_CUE_DURATION = 0xb2;
const ID_CUE_TRACK_POSITIONS = 0xb7;
const ID_CUE_TRACK = 0xf7;
const ID_CUE_CLUSTER_POSITION = 0xf1;
const ID_CUE_RELATIVE_POSITION = 0xf0;
const ID_SIMPLE_BLOCK = 0xa3;
const ID_BLOCK_GROUP = 0xa0;
const ID_BLOCK = 0xa1;
const ID_BLOCK_DURATION = 0x9b;

const TRACK_VIDEO = 1;
const TRACK_AUDIO = 2;
const TRACK_SUBTITLE = 17;
const TRACK_METADATA = 33;

/**
 * Blocks read at once. Node runs file reads on 4 threads by default, and the
 * video being played is read there too: one is left free for it.
 */
const PARALLEL_READS = 3;
/** A file starting later than this has its times shifted by ffmpeg: left to it. */
const MAX_START_MS = 100;
/** Covers nearly every subtitle line in one read. */
const READ_BYTES = 4096;
/** Same for pictures, which are larger. */
const PICTURE_READ_BYTES = 64 * 1024;
const MAX_BLOCK_BYTES = 1024 * 1024;
/** Cluster ID (4 bytes) and its size field (1 to 8 bytes). */
const CLUSTER_HEADER_MIN = 5;
const CLUSTER_HEADER_MAX = 12;

export interface IndexedSubtitle {
	format: 'srt' | 'ass' | 'sup';
	content: string | Buffer;
}

/** When one block of the track is shown, without what it shows. */
export interface IndexedTiming {
	startMs: number;
	/** Same as the start when the file does not say. */
	endMs: number;
	/** Size of the block's content; null when the index alone gave the times. */
	bytes: number | null;
}

interface SubtitleTrack {
	number: number;
	format: IndexedSubtitle['format'];
	/** ASS script header; empty for the others. */
	header: string;
	decode: (data: Buffer) => Buffer;
}

interface CuePosition {
	timeMs: number;
	/** Null when the index does not say how long the line lasts. */
	durationMs: number | null;
	cluster: number;
	relative: number;
}

interface SubtitleLine {
	startMs: number;
	endMs: number;
	data: Buffer;
}

function uint(data: Buffer): number {
	return readUint(data, 0, data.length);
}

/** Undo the track's compression; null when it uses something else. */
function decoderFor(encodings: Buffer | null): SubtitleTrack['decode'] | null {
	if (!encodings) return (data) => data;
	const list = [...children(encodings)].filter((child) => child.id === ID_CONTENT_ENCODING);
	if (list.length !== 1) return null;
	let algo = 0;
	let settings: Buffer = Buffer.alloc(0);
	let compressed = false;
	for (const field of children(list[0].data)) {
		if (field.id === ID_CONTENT_ENCODING_TYPE && uint(field.data) !== 0) return null;
		if (field.id !== ID_CONTENT_COMPRESSION) continue;
		compressed = true;
		for (const option of children(field.data)) {
			if (option.id === ID_CONTENT_COMP_ALGO) algo = uint(option.data);
			else if (option.id === ID_CONTENT_COMP_SETTINGS) settings = option.data;
		}
	}
	if (!compressed) return null;
	if (algo === 0) return (data) => inflateSync(data);
	if (algo === 3) return (data) => Buffer.concat([settings, data]);
	return null;
}

/** The track ffprobe lists at `streamIndex`, when it is SRT, ASS or PGS. */
function findTrack(tracks: Buffer, streamIndex: number): SubtitleTrack | null {
	let index = -1;
	for (const entry of children(tracks)) {
		if (entry.id !== ID_TRACK_ENTRY) continue;
		const fields = new Map<number, Buffer>();
		for (const field of children(entry.data)) fields.set(field.id, field.data);
		const type = uint(fields.get(ID_TRACK_TYPE) ?? Buffer.alloc(0));
		// ffprobe numbers only these; other track types are not streams.
		if (![TRACK_VIDEO, TRACK_AUDIO, TRACK_SUBTITLE, TRACK_METADATA].includes(type)) continue;
		index += 1;
		if (index !== streamIndex) continue;

		const number = fields.get(ID_TRACK_NUMBER);
		const codec = fields.get(ID_CODEC_ID)?.toString('latin1').replace(/\0+$/, '');
		const decode = decoderFor(fields.get(ID_CONTENT_ENCODINGS) ?? null);
		if (type !== TRACK_SUBTITLE || !number || !decode) return null;
		if (codec === 'S_TEXT/UTF8') {
			return { number: uint(number), format: 'srt', header: '', decode };
		}
		if (codec === 'S_TEXT/ASS' || codec === 'S_TEXT/SSA') {
			const header = fields.get(ID_CODEC_PRIVATE)?.toString('utf8').replace(/\0+$/, '');
			return header ? { number: uint(number), format: 'ass', header, decode } : null;
		}
		if (codec === 'S_HDMV/PGS') {
			return { number: uint(number), format: 'sup', header: '', decode };
		}
		return null;
	}
	return null;
}

/** Every indexed block of the track in file order; null if they cannot be relied on. */
function findCues(cues: Buffer, track: number, msPerTick: number): CuePosition[] | null {
	const found: CuePosition[] = [];
	let firstMs = Infinity;
	for (const point of children(cues)) {
		if (point.id !== ID_CUE_POINT) continue;
		let time: number | null = null;
		const positions: Buffer[] = [];
		for (const field of children(point.data)) {
			if (field.id === ID_CUE_TIME) time = uint(field.data);
			else if (field.id === ID_CUE_TRACK_POSITIONS) positions.push(field.data);
		}
		if (time !== null) firstMs = Math.min(firstMs, time * msPerTick);
		for (const position of positions) {
			let cueTrack: number | null = null;
			let cluster: number | null = null;
			let relative: number | null = null;
			let duration: number | null = null;
			for (const field of children(position)) {
				if (field.id === ID_CUE_TRACK) cueTrack = uint(field.data);
				else if (field.id === ID_CUE_CLUSTER_POSITION) cluster = uint(field.data);
				else if (field.id === ID_CUE_RELATIVE_POSITION) relative = uint(field.data);
				else if (field.id === ID_CUE_DURATION) duration = uint(field.data);
			}
			if (cueTrack !== track) continue;
			if (time === null || cluster === null || relative === null) return null;
			found.push({
				timeMs: time * msPerTick,
				durationMs: duration === null ? null : duration * msPerTick,
				cluster,
				relative
			});
		}
	}
	if (firstMs > MAX_START_MS) return null;
	return found.sort((a, b) => a.cluster - b.cluster || a.relative - b.relative);
}

interface Block {
	payload: Buffer;
	/** Null when the block does not say how long it lasts. */
	ticks: number | null;
}

/** Payload and duration (in ticks) of a BlockGroup, or null if it is not the track's. */
function parseBlockGroup(data: Buffer, track: number): Block | null {
	let block: Buffer | null = null;
	let ticks: number | null = null;
	for (const field of children(data)) {
		if (field.id === ID_BLOCK) block = field.data;
		else if (field.id === ID_BLOCK_DURATION) ticks = uint(field.data);
	}
	return block && parseBlock(block, ticks, track);
}

function parseBlock(block: Buffer, ticks: number | null, track: number): Block | null {
	if (block.length < 4) return null;
	// Track number (EBML varint), 16-bit relative time, flags.
	let length = 1;
	while (length <= 4 && (block[0] & (0x80 >> (length - 1))) === 0) length += 1;
	if (length > 4 || block.length < length + 3) return null;
	const number = readUint(block, 0, length) - 0x80 * 2 ** (7 * (length - 1));
	const laced = (block[length + 2] & 0x06) !== 0;
	if (number !== track || laced) return null;
	return { payload: block.subarray(length + 3), ticks };
}

async function readBlock(
	handle: FileHandle,
	clusterOffset: number,
	relative: number,
	track: SubtitleTrack
): Promise<Block | null> {
	// The position counts from the cluster's content, whose header length varies
	// with the cluster size. Reading that header would cost a second seek, so
	// every possible length is tried: only the right one lands on a block of
	// this track.
	const start = clusterOffset + CLUSTER_HEADER_MIN + relative;
	const pictures = track.format === 'sup';
	const readBytes = pictures ? PICTURE_READ_BYTES : READ_BYTES;
	const buffer = Buffer.alloc(readBytes);
	const { bytesRead } = await handle.read(buffer, 0, readBytes, start);
	const window = buffer.subarray(0, bytesRead);
	for (let shift = 0; shift <= CLUSTER_HEADER_MAX - CLUSTER_HEADER_MIN; shift += 1) {
		const header = elementHeader(window, shift);
		if (!header || header.size === null) continue;
		const simple = pictures && header.id === ID_SIMPLE_BLOCK;
		if (header.id !== ID_BLOCK_GROUP && !simple) continue;
		if (header.size > MAX_BLOCK_BYTES) continue;
		const from = shift + header.headerLen;
		const data =
			from + header.size <= window.length
				? window.subarray(from, from + header.size)
				: await readFully(handle, start + from, header.size);
		if (!data) continue;
		const block = simple
			? parseBlock(data, null, track.number)
			: parseBlockGroup(data, track.number);
		// A line of text needs its end; a picture stays until the next one.
		if (block && (pictures || block.ticks !== null)) return block;
	}
	return null;
}

function timestamp(ms: number, separator: ',' | '.', digits: 2 | 3): string {
	const unit = digits === 3 ? 1 : 10;
	const total = Math.round(ms / unit);
	const perSecond = 1000 / unit;
	const seconds = Math.floor(total / perSecond);
	const pad = (value: number, width = 2) => String(value).padStart(width, '0');
	return (
		`${pad(Math.floor(seconds / 3600))}:${pad(Math.floor(seconds / 60) % 60)}:${pad(seconds % 60)}` +
		`${separator}${pad(total % perSecond, digits)}`
	);
}

function textOf(data: Buffer): string {
	return data.toString('utf8').replace(/\0+$/, '');
}

function toSrt(lines: SubtitleLine[]): string {
	return lines
		.map(({ startMs, endMs, data }, index) => {
			// A blank line would end the cue early.
			const body = textOf(data)
				.replace(/\r\n?/g, '\n')
				.replace(/\n{2,}/g, '\n')
				.trim();
			return `${index + 1}\n${timestamp(startMs, ',', 3)} --> ${timestamp(endMs, ',', 3)}\n${body}\n`;
		})
		.join('\n');
}

/** Matroska stores an ASS line as `ReadOrder,Layer,Style,...`, without its times. */
function toAss(header: string, lines: SubtitleLine[]): string | null {
	const events: string[] = [];
	for (const { startMs, endMs, data } of lines) {
		const match = /^\d+,([^,]*),([\s\S]*)$/.exec(textOf(data));
		if (!match) return null;
		const times = `${timestamp(startMs, '.', 2)},${timestamp(endMs, '.', 2)}`;
		events.push(`Dialogue: ${match[1]},${times},${match[2].replace(/[\r\n]+/g, '\\N')}`);
	}
	return `${header.trimEnd()}\n${events.join('\n')}\n`;
}

const PGS_COMPOSITION = 0x16;
/** Fewer pictures than this say nothing about how the file indexes them. */
const MIN_PICTURES = 6;

/**
 * Matroska stores the segments of a picture without the header a .sup file gives
 * each of them: "PG", the time to show it in 90 kHz ticks and a decoding time.
 */
function toSup(lines: SubtitleLine[]): Buffer | null {
	const parts: Buffer[] = [];
	let clears = 0;
	for (const { startMs, data } of lines) {
		let offset = 0;
		while (offset + 3 <= data.length) {
			const end = offset + 3 + data.readUInt16BE(offset + 1);
			if (end > data.length) return null;
			// The object count of a composition is its last fixed byte: 0 clears the screen.
			if (data[offset] === PGS_COMPOSITION && data[offset + 3 + 10] === 0) clears += 1;
			const header = Buffer.alloc(10);
			header.write('PG', 0, 'latin1');
			header.writeUInt32BE(Math.round(startMs * 90) >>> 0, 2);
			parts.push(header, data.subarray(offset, end));
			offset = end;
		}
	}
	// Without its clearing pictures in the index, every subtitle would stay on screen.
	if (lines.length >= MIN_PICTURES && clears === 0) return null;
	return Buffer.concat(parts);
}

/**
 * One subtitle track being read line by line. `readWindow` moves a passage to
 * the front of the queue, so what is on screen does not wait for the rest.
 */
export class IndexedSubtitleReader {
	private readonly lines: Array<SubtitleLine | undefined>;
	private readonly claimed: boolean[];
	private next = 0;
	private urgent: number[] = [];
	private readonly waiting = new Set<() => void>();
	private stopped = false;

	private constructor(
		private readonly handle: FileHandle,
		private readonly segmentStart: number,
		private readonly msPerTick: number,
		private readonly track: SubtitleTrack,
		private readonly cues: CuePosition[]
	) {
		this.lines = new Array(cues.length);
		this.claimed = new Array(cues.length).fill(false);
	}

	/** Null when the file has no usable index for this track. */
	static async open(filePath: string, streamIndex: number): Promise<IndexedSubtitleReader | null> {
		if (!filePath.toLowerCase().endsWith('.mkv')) return null;
		let handle: FileHandle | null = null;
		let reader: IndexedSubtitleReader | null = null;
		try {
			handle = await open(filePath, 'r');
			const sections = await readMkvSections(handle);
			const track = sections && findTrack(sections.tracks, streamIndex);
			if (!sections || !track) return null;
			const msPerTick = parseInfo(sections.info).timestampScale / 1_000_000;
			const cues = findCues(sections.cues, track.number, msPerTick);
			// No entry can also mean the muxer did not index subtitles.
			if (!cues || cues.length === 0) return null;
			reader = new IndexedSubtitleReader(handle, sections.segmentStart, msPerTick, track, cues);
			return reader;
		} catch {
			return null;
		} finally {
			if (!reader) await handle?.close().catch(() => undefined);
		}
	}

	/** Read every line. Null when one of them cannot be read. */
	async readAll(signal?: AbortSignal): Promise<IndexedSubtitle | null> {
		await Promise.all(Array.from({ length: PARALLEL_READS }, () => this.work(signal)));
		return this.stopped ? null : this.format(this.lines as SubtitleLine[]);
	}

	/**
	 * When each block is shown. The index is enough for text, as mkvmerge and
	 * ffmpeg store how long a line lasts; pictures are read, since only their size
	 * tells one that clears the screen. Null when one of them cannot be read.
	 */
	async readTimings(signal?: AbortSignal): Promise<IndexedTiming[] | null> {
		if (this.track.format !== 'sup' && this.cues.every((cue) => cue.durationMs !== null)) {
			return this.cues.map(({ timeMs, durationMs }) => ({
				startMs: timeMs,
				endMs: timeMs + (durationMs ?? 0),
				bytes: null
			}));
		}
		if (!(await this.readAll(signal))) return null;
		return (this.lines as SubtitleLine[]).map(({ startMs, endMs, data }) => ({
			startMs,
			endMs,
			bytes: data.length
		}));
	}

	/** To call once `readAll` is over: passages still missing are given up. */
	async close(): Promise<void> {
		this.stopped = true;
		this.wake();
		await this.handle.close().catch(() => undefined);
	}

	/**
	 * The lines starting between two file times, read before all others (empty
	 * content when nobody speaks). `readAll` does the reading: null when it stops
	 * first.
	 */
	async readWindow(fromMs: number, toMs: number): Promise<IndexedSubtitle | null> {
		const wanted: number[] = [];
		this.cues.forEach(({ timeMs }, index) => {
			if (timeMs >= fromMs && timeMs <= toMs) wanted.push(index);
		});
		this.urgent = wanted.filter((index) => !this.claimed[index]);
		while (!wanted.every((index) => this.lines[index])) {
			if (this.stopped) return null;
			await new Promise<void>((resolve) => this.waiting.add(resolve));
		}
		if (wanted.length === 0) return { format: this.track.format, content: '' };
		return this.format(wanted.map((index) => this.lines[index] as SubtitleLine));
	}

	private wake(): void {
		for (const resolve of this.waiting) resolve();
		this.waiting.clear();
	}

	private take(): number | null {
		let index = this.urgent.shift();
		while (index !== undefined && this.claimed[index]) index = this.urgent.shift();
		if (index === undefined) {
			while (this.next < this.cues.length && this.claimed[this.next]) this.next += 1;
			if (this.next >= this.cues.length) return null;
			index = this.next;
		}
		this.claimed[index] = true;
		return index;
	}

	private async work(signal?: AbortSignal): Promise<void> {
		while (!this.stopped) {
			const index = signal?.aborted ? null : this.take();
			if (index === null) {
				if (signal?.aborted) this.stopped = true;
				return;
			}
			try {
				const cue = this.cues[index];
				const block = await readBlock(
					this.handle,
					this.segmentStart + cue.cluster,
					cue.relative,
					this.track
				);
				if (!block) {
					this.stopped = true;
					return;
				}
				this.lines[index] = {
					startMs: cue.timeMs,
					endMs: cue.timeMs + (block.ticks ?? 0) * this.msPerTick,
					// A copy: the payload is a slice of the whole read, which would stay in
					// memory with it, thousands of times for one track.
					data: Buffer.from(this.track.decode(block.payload))
				};
				this.wake();
			} catch {
				// Not rethrown: the other reads have to end before the file is closed.
				this.stopped = true;
			}
		}
		this.wake();
	}

	private format(lines: SubtitleLine[]): IndexedSubtitle | null {
		const { format, header } = this.track;
		const content =
			format === 'sup' ? toSup(lines) : format === 'srt' ? toSrt(lines) : toAss(header, lines);
		return content === null ? null : { format, content };
	}
}
