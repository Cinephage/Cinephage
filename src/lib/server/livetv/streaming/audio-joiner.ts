/** Puts sound between the pictures of a transport stream that comes without it. */

import type { AudioUnit } from './audio-segment.js';
import {
	concatBytes,
	isAudio,
	isProgramMap,
	isVideo,
	numberPackets,
	programNumber,
	readPesTimes,
	readProgram,
	readSection,
	tableToPackets,
	tableVersion,
	ticksBetween,
	TS_PACKET_BYTES,
	tsPackets,
	withStream,
	type StreamFormat
} from './mpeg-ts.js';

const FIRST_AUDIO_PID = 0x101;
/** The one after it marks packets without content. */
const LAST_PID = 0x1ffe;
/** Streams repeat their table some ten times a second; each one here is built anew */
const MAX_TABLES = 1_000;

/** The pictures of a segment, as far as the sound has to know them */
export interface Pictures {
	/** When the first one is decoded, in ticks of 90 kHz */
	start: number;
	/** The same for the last one */
	end: number;
	pid: number;
	program: number;
	pmtPid: number;
	/** Every PID in use */
	pids: Set<number>;
	/** The segment has sound of its own */
	hasAudio: boolean;
	/** How often the program table comes */
	tableCount: number;
}

/** @returns null when the segment has no tables or no times to go by. */
export function readPictures(video: Uint8Array): Pictures | null {
	const program = readProgram(video);
	if (!program) return null;
	const { number, pmtPid, pcrPid, streams } = program;
	const pid = streams.find(isVideo)?.pid ?? pcrPid;
	const pids = new Set([pmtPid, pcrPid, ...streams.map((stream) => stream.pid)]);

	let start: number | null = null;
	let end = 0;
	let tableCount = 0;
	for (const packet of tsPackets(video)) {
		pids.add(packet.pid);
		if (packet.pid === pmtPid && packet.starts) tableCount++;
		if (packet.pid !== pid || !packet.starts) continue;
		const times = readPesTimes(video, packet);
		if (!times) continue;
		start ??= times.decoded;
		end = times.decoded;
	}
	if (start === null) return null;
	const hasAudio = streams.some(isAudio);
	return { start, end, pid, program: number, pmtPid, pids, hasAudio, tableCount };
}

/** Keeps the PID and the counters of the sound from one segment to the next. */
export class AudioJoiner {
	private pid = FIRST_AUDIO_PID;
	private audioCounter = 0;
	/** By the PID of the table */
	private readonly tableCounters = new Map<number, number>();
	/** The last table sent, but for its version */
	private table: Uint8Array | null = null;
	private version = 0;

	/**
	 * Add sound to a segment. Its tables name the sound, and each unit comes
	 * before the first picture that is decoded at its time or later. All time
	 * stamps and every other packet stay as they are. A segment that uses every PID
	 * or is full of tables comes back as it is.
	 *
	 * @param units - In the order of their times; their packets are changed
	 */
	join(
		video: Uint8Array,
		pictures: Pictures,
		units: AudioUnit[],
		format: StreamFormat
	): Uint8Array {
		let pid = this.pid;
		while (pictures.pids.has(pid)) pid++;
		if (pid > LAST_PID || pictures.tableCount > MAX_TABLES) return video;
		this.pid = pid;

		const parts: Uint8Array[] = [];
		let copied = 0;
		const copyUntil = (offset: number) => {
			if (offset > copied) parts.push(video.subarray(copied, offset));
			copied = offset;
		};
		let next = 0;
		const addUnit = () => {
			const { packets } = units[next++];
			this.audioCounter = numberPackets(packets, this.pid, this.audioCounter);
			parts.push(packets);
		};

		let end = 0;
		let replacingTable = false;
		for (const packet of tsPackets(video)) {
			end = packet.offset + TS_PACKET_BYTES;
			if (packet.pid === pictures.pmtPid) {
				const section = packet.starts ? readSection(video, packet) : null;
				if (packet.starts) {
					replacingTable =
						section !== null &&
						isProgramMap(section) &&
						programNumber(section) === pictures.program;
				}
				if (!replacingTable) continue;
				copyUntil(packet.offset);
				if (section) {
					// The first one follows a table that went out as it came.
					const counter = this.tableCounters.get(packet.pid) ?? video[packet.offset + 3] & 0x0f;
					const packets = this.tablePackets(section, format);
					this.tableCounters.set(packet.pid, numberPackets(packets, packet.pid, counter));
					parts.push(packets);
				}
				copied = end;
			} else if (packet.pid === pictures.pid && packet.starts && next < units.length) {
				const times = readPesTimes(video, packet);
				if (!times || ticksBetween(times.decoded, units[next].time) > 0) continue;
				copyUntil(packet.offset);
				while (next < units.length && ticksBetween(times.decoded, units[next].time) <= 0) addUnit();
			}
		}
		copyUntil(end);
		while (next < units.length) addUnit();
		copyUntil(video.length);
		return concatBytes(parts);
	}

	private tablePackets(section: Uint8Array, format: StreamFormat): Uint8Array {
		const stream = { ...format, pid: this.pid };
		const table = withStream(section, stream, 0);
		if (!this.table || Buffer.compare(this.table, table) !== 0) {
			// Players read a table again only when its version changes.
			this.version = ((this.table ? this.version : tableVersion(section)) + 1) % 32;
			this.table = table;
		}
		return tableToPackets(withStream(section, stream, this.version));
	}
}
