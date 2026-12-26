/**
 * Keeps one program layout for a whole transport stream that is put together
 * from HLS segments.
 *
 * Segments need not agree about their PIDs: advertisements that are inserted by
 * the server often come from another muxer than the programme, and so does a
 * backup source. Many readers choose their streams once, at the start, and lose
 * what moves to another PID later. So every segment is given the tables and PIDs
 * of the first one. Time stamps and payload are never touched.
 */

import { createChildLogger } from '#lib/logging/index.js';
import {
	continuityCounter,
	crc32,
	cutSection,
	hasPayload,
	isProgramAssociation,
	isProgramMap,
	privateCodec,
	programTables,
	readProgramTables,
	tableToPackets,
	TS_PACKET_BYTES,
	tsPackets,
	type Program,
	type ProgramTables
} from './mpeg-ts.js';
import { Counting } from './program-counting.js';
import {
	agrees,
	keptPids,
	listsAll,
	mapOnto,
	MAX_SECTION_BYTES,
	namesSameStreams
} from './program-pairing.js';

const logger = createChildLogger({ module: 'ProgramLayout', logDomain: 'livetv' as const });

const PAT_PID = 0;
/** Below this the PIDs belong to the tables of the standard, not to a program */
const FIRST_PROGRAM_PID = 0x20;
const NULL_PID = 0x1fff;
const PRIVATE_DATA_TYPE = 0x06;
/**
 * How much larger replaced tables may make a segment. A segment full of short
 * tables would grow many times over when the first one had long ones.
 */
const MAX_GROWTH_BYTES = 256 * 1024;

const NOT_MAPPED = 'A segment does not fit the layout of the first one, sent as it is';
const LEFT_OUT = 'A picture or sound has no place in the layout of the first segment, left out';

/** How the segments of one layout are rewritten */
interface Rewrite {
	/** Where they have their program map */
	pmtPid: number;
	/** The PIDs that are carried on, and what they become */
	pids: Map<number, number>;
	/** The layout that the segment is put into */
	reference: ProgramTables;
	/** The layout of the segment, when a picture or sound of it is left out */
	leftOut?: Program;
}

/** One for each response. */
export class ProgramLayout {
	/** The tables of the first segment sent that had any, and what was added */
	private reference: ProgramTables | null = null;
	/** Streams were added to the layout: it is sent whole from then on */
	private isExtended = false;
	/** For the last segment with tables; null when it went out as it came */
	private last: Rewrite | null = null;
	/** The PIDs that the last segment sent carried on; null when it went as it came */
	private carried: Map<number, number> | null = null;
	/** The last continuity counter sent on each PID */
	private counters = new Map<number, number>();
	/** Something was rewritten: from then on every segment is numbered anew */
	private isRenumbering = false;
	private readonly warnings = new Set<string>();

	constructor(private readonly lineupItemId: string) {}

	/**
	 * Fit the next segment of the response into the layout.
	 *
	 * @returns The segment itself as long as nothing had to be changed
	 */
	apply(segment: Uint8Array): Uint8Array {
		const tables = readProgramTables(segment);
		const rewrite = tables ? this.plan(segment, tables) : this.lastFor(segment);
		const output = rewrite && this.rewrite(segment, rewrite);
		if (output) {
			// Only now: a layout that was not sent is not one to hold on to.
			this.extendTo(rewrite.reference);
			if (rewrite.leftOut) this.warn(LEFT_OUT, rewrite.leftOut);
		} else if (rewrite) {
			this.warn(NOT_MAPPED, tables?.program);
		}
		if (tables) this.last = output ? rewrite : null;
		this.carried = output ? rewrite.pids : null;
		return output ?? this.pass(segment);
	}

	/**
	 * What follows comes from another source, so its segments without tables
	 * are not like the ones before. The layout of the response stays.
	 */
	sourceChanged(): void {
		this.last = null;
	}

	private extendTo(reference: ProgramTables): void {
		this.isExtended ||= reference.pmt !== this.reference!.pmt;
		this.reference = reference;
	}

	/**
	 * A segment without tables is rewritten as the last one with tables only when
	 * all its PIDs are of that one: else it can be of the first layout.
	 */
	private lastFor(segment: Uint8Array): Rewrite | null {
		const { last } = this;
		if (!last) return null;
		for (const { pid } of tsPackets(segment)) {
			if (pid < FIRST_PROGRAM_PID || pid === NULL_PID || pid === last.pmtPid) continue;
			if (!last.pids.has(pid)) return null;
		}
		return last;
	}

	/** @returns null when the segment is to go out as it came */
	private plan(segment: Uint8Array, { program, pat, pmt }: ProgramTables): Rewrite | null {
		const { reference } = this;
		if (!reference) {
			if (pat.length <= MAX_SECTION_BYTES && pmt.length <= MAX_SECTION_BYTES) {
				// Copies, so as not to hold on to the whole segment
				this.reference = { program, pat: pat.slice(), pmt: pmt.slice() };
			}
			return null;
		}
		const changed = changeWithin(segment, program);
		if (changed) {
			this.warn(NOT_MAPPED, changed);
			return null;
		}
		const { pmtPid } = program;
		if (agrees(program, reference.program)) {
			if (!this.isExtended || listsAll(program, reference.program)) return null;
			// It gets the extended tables, so that the response keeps one program map.
			// What they have no place for is dropped, as in any rewritten segment.
			return { pmtPid, pids: keptPids(program, reference.program), reference };
		}

		const mapping = mapOnto(program, reference);
		if (!mapping) {
			this.warn(NOT_MAPPED, program);
			return null;
		}
		// The segment that brings a new stream on a free PID needs no change.
		if (agrees(program, mapping.reference.program)) {
			this.extendTo(mapping.reference);
			return null;
		}
		return {
			pmtPid,
			pids: mapping.pids,
			reference: mapping.reference,
			leftOut: mapping.leavesOut ? program : undefined
		};
	}

	/**
	 * Replace the tables, move the streams to their PIDs and drop what the
	 * layout has no place for, and whatever is between the packets.
	 *
	 * @returns null when the tables would make the segment too large
	 */
	private rewrite(segment: Uint8Array, { pmtPid, pids, reference }: Rewrite): Uint8Array | null {
		const pat = tableToPackets(reference.pat);
		const pmt = tableToPackets(reference.pmt);
		const output = new Uint8Array(segment.length + MAX_GROWTH_BYTES);
		const counting = new Counting(new Map(this.counters));
		const isIntact = intactTables();
		/** The PIDs on which a PES packet or table has started */
		const started = new Set<number>();
		let length = 0;
		let growth = 0;
		const add = (bytes: Uint8Array) => {
			output.set(bytes, length);
			length += bytes.length;
			return output.subarray(length - bytes.length, length);
		};

		for (const packet of tsPackets(segment)) {
			const { offset, pid, starts } = packet;
			const source = segment.subarray(offset, offset + TS_PACKET_BYTES);
			if (pid === PAT_PID || pid === pmtPid) {
				// A table goes out whole where it starts; the rest of the old one is gone.
				const section = starts ? cutSection(segment, packet) : null;
				growth -= TS_PACKET_BYTES;
				if (!section || !isIntact(pid, section)) continue;
				const isAssociation = pid === PAT_PID;
				if (!(isAssociation ? isProgramAssociation(section) : isProgramMap(section))) continue;
				const table = isAssociation ? pat : pmt;
				growth += table.length;
				if (growth > MAX_GROWTH_BYTES) return null;
				counting.table(add(table), isAssociation ? PAT_PID : reference.program.pmtPid);
				continue;
			}
			const target = pids.get(pid);
			if (pid >= FIRST_PROGRAM_PID && pid !== NULL_PID) {
				if (target === undefined) continue;
				if (starts) started.add(pid);
				// The cut rest of something that the reader never saw the start of,
				// unless the segment before led to the same place.
				const isMoved = (this.carried ? this.carried.get(pid) : pid) !== target;
				if (isMoved && !started.has(pid) && hasPayload(source, 0)) continue;
			}
			const copy = add(source);
			if (pid !== NULL_PID) counting.number(copy, pid, target ?? pid);
		}
		this.counters = counting.counters;
		this.isRenumbering = true;
		return output.subarray(0, length);
	}

	/**
	 * Send a segment as it came, and note its counters. After a rewritten one only
	 * the counters are its own no more: sources need not go on with them from
	 * segment to segment, and a reader takes a packet with the counter it just
	 * saw for one sent twice, which it may drop.
	 */
	private pass(segment: Uint8Array): Uint8Array {
		if (!this.isRenumbering) {
			for (const { offset, pid } of tsPackets(segment)) {
				if (hasPayload(segment, offset)) {
					this.counters.set(pid, continuityCounter(segment, offset));
				}
			}
			return segment;
		}
		const output = segment.slice();
		const counting = new Counting(this.counters);
		for (const { offset, pid } of tsPackets(output)) {
			if (pid === NULL_PID) continue;
			counting.number(output.subarray(offset, offset + TS_PACKET_BYTES), pid, pid);
		}
		return output;
	}

	/** Once for each response and each kind of trouble */
	private warn(message: string, segment?: Program): void {
		if (this.warnings.has(message)) return;
		this.warnings.add(message);
		logger.warn(
			{
				lineupItemId: this.lineupItemId,
				first: layoutOf(this.reference!.program),
				segment: segment && layoutOf(segment)
			},
			`[ProgramLayout] ${message}`
		);
	}
}

/**
 * A segment whose layout changes within has no single mapping.
 *
 * @returns The other layout, or null when there is none
 */
function changeWithin(segment: Uint8Array, program: Program): Program | null {
	for (const table of programTables(segment, program)) {
		if (!table) return program;
		if ('streams' in table) {
			if (!namesSameStreams(program, table)) return table;
		} else if (table.pmtPid !== program.pmtPid) {
			return { ...program, ...table };
		}
	}
	return null;
}

/** Tells whether the CRC of a table is right; one seen before is not summed again. */
function intactTables(): (pid: number, section: Uint8Array) => boolean {
	const known = new Map<number, Uint8Array>();
	return (pid, section) => {
		const last = known.get(pid);
		if (last && Buffer.compare(last, section) === 0) return true;
		if (crc32(section) !== 0) return false;
		known.set(pid, section);
		return true;
	};
}

/** PIDs, types and the codecs of private data, for the log */
function layoutOf({ pmtPid, pcrPid, streams }: Program) {
	return {
		pmtPid,
		pcrPid,
		streams: streams.map((stream) => {
			const { pid, type } = stream;
			return type === PRIVATE_DATA_TYPE
				? { pid, type, codec: privateCodec(stream) }
				: { pid, type };
		})
	};
}
