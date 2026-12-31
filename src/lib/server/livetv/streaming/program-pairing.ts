/**
 * How the streams of one program layout go into another: which of them are the
 * same, which are added and which have no place.
 */

import {
	isAudio,
	isVideo,
	privateCodec,
	tableVersion,
	withStream,
	type ElementaryStream,
	type Program,
	type ProgramTables
} from './mpeg-ts.js';

const PRIVATE_DATA_TYPE = 0x06;
/** MPEG-1 and MPEG-2: a decoder of the second reads the first */
const PAIRED_TYPES = new Map([
	[0x02, 0x01],
	[0x04, 0x03]
]);
/** AC-3 and E-AC-3 have stream types of their own, or are announced in private data */
const PRIVATE_CODECS = new Map([
	[0x81, 'AC-3'],
	[0x87, 'EAC3']
]);
/** Where an added stream goes when its own PID is taken */
const FIRST_ADDED_PID = 0x101;
/** Packets without content; as the PID of the clock, there is none */
const NULL_PID = 0x1fff;
const PAT_PID = 0;
/** A table with the longest `section_length` that the standard allows */
export const MAX_SECTION_BYTES = 3 + 1021;

export interface Mapping {
	/** The layout, with the streams that were added to it */
	reference: ProgramTables;
	/** For each PID of the segment that is carried on, the PID it gets */
	pids: Map<number, number>;
	/** A picture or sound of the segment has no place */
	leavesOut: boolean;
}

/**
 * Metadata, subtitles and the like are neither; nor is what is announced on the
 * PID of the packets without content.
 */
function isPictureOrSound(stream: ElementaryStream): boolean {
	return stream.pid !== NULL_PID && (isVideo(stream) || isAudio(stream));
}

/** What has to be the same for a picture or a sound to take the place of another */
function codecOf(stream: ElementaryStream): string {
	const { type } = stream;
	const named = type === PRIVATE_DATA_TYPE ? privateCodec(stream) : PRIVATE_CODECS.get(type);
	if (named !== undefined) return `${PRIVATE_DATA_TYPE} ${named}`;
	return String(PAIRED_TYPES.get(type) ?? type);
}

/** Type and codec, without regard to what may take whose place */
function isSameFormat(one: ElementaryStream, other: ElementaryStream): boolean {
	return one.type === other.type && codecOf(one) === codecOf(other);
}

/** Whether every picture and sound of one layout is in the other, on its PID */
function namesEvery(streams: ElementaryStream[], others: ElementaryStream[]): boolean {
	return streams
		.filter(isPictureOrSound)
		.every((stream) =>
			others.some((other) => other.pid === stream.pid && isSameFormat(other, stream))
		);
}

/** Whether a segment can go out as it is. It may list fewer streams. */
export function agrees(segment: Program, reference: Program): boolean {
	return (
		segment.number === reference.number &&
		segment.pmtPid === reference.pmtPid &&
		segment.pcrPid === reference.pcrPid &&
		namesEvery(segment.streams, reference.streams)
	);
}

/** Whether a segment lists every picture and sound of the reference */
export function listsAll(segment: Program, reference: Program): boolean {
	return namesEvery(reference.streams, segment.streams);
}

/** For a segment that agrees: the PIDs that its packets stay on */
export function keptPids(segment: Program, reference: Program): Map<number, number> {
	const kept = segment.streams.filter(({ pid, type }) =>
		reference.streams.some((other) => other.pid === pid && other.type === type)
	);
	return new Map([...kept.map(({ pid }) => pid), segment.pcrPid].map((pid) => [pid, pid]));
}

/** Whether two program maps of one segment name the same pictures and sounds */
export function namesSameStreams(one: Program, other: Program): boolean {
	const names = ({ streams }: Program) =>
		streams
			.filter(isPictureOrSound)
			.map((stream) => `${stream.pid} ${stream.type} ${codecOf(stream)}`)
			.sort()
			.join();
	return names(one) === names(other);
}

/**
 * Pair the streams of a segment with those of the reference by what they are, in
 * table order: muxers differ in whether they list the picture or the sound
 * first. A picture or sound of a kind that the reference has none of is added.
 * So is a sound when none of the segment has a partner: a response must not stay
 * silent because it began with another codec. What else has no partner is left
 * out.
 *
 * @returns null when the segment cannot be mapped: it has another video codec,
 * or its clock cannot follow
 */
export function mapOnto(segment: Program, reference: ProgramTables): Mapping | null {
	const free = reference.program.streams.filter(({ pid }) => pid !== NULL_PID);
	const pids = new Map<number, number>();
	const unpaired: ElementaryStream[] = [];
	const paired = { picture: false, sound: false };
	const kindOf = (stream: ElementaryStream) => (isVideo(stream) ? 'picture' : 'sound');
	for (const stream of segment.streams) {
		if (stream.pid === NULL_PID) continue;
		const isMain = isPictureOrSound(stream);
		const at = free.findIndex((other) =>
			isMain
				? isPictureOrSound(other) && codecOf(other) === codecOf(stream)
				: !isPictureOrSound(other) &&
					other.type === stream.type &&
					Buffer.compare(other.descriptors, stream.descriptors) === 0
		);
		if (at !== -1) {
			pids.set(stream.pid, free.splice(at, 1)[0].pid);
			if (isMain) paired[kindOf(stream)] = true;
		} else if (isMain) {
			unpaired.push(stream);
		}
	}

	const added: ElementaryStream[] = [];
	let leavesOut = false;
	for (const stream of unpaired) {
		const kind = kindOf(stream);
		const isNewKind = !reference.program.streams.some(
			(other) => isPictureOrSound(other) && kindOf(other) === kind
		);
		if (isNewKind) added.push(stream);
		else if (paired[kind]) leavesOut = true;
		else if (kind === 'picture') return null;
		else {
			added.push(stream);
			// One such sound is enough: the others are left out.
			paired.sound = true;
		}
	}

	let { pmt } = reference;
	const { pmtPid, pcrPid } = reference.program;
	const streams = [...reference.program.streams];
	const used = new Set([pmtPid, pcrPid, ...streams.map(({ pid }) => pid)]);
	// Players read a table again only when its version changes.
	const version = (tableVersion(pmt) + 1) % 32;
	for (const stream of added) {
		let { pid } = stream;
		// A table of this length names far fewer PIDs than are left.
		if (used.has(pid)) {
			for (pid = FIRST_ADDED_PID; used.has(pid); pid++);
		}
		const extended = withStream(pmt, { ...stream, pid }, version);
		if (extended.length > MAX_SECTION_BYTES) {
			leavesOut = true;
			continue;
		}
		pmt = extended;
		used.add(pid);
		pids.set(stream.pid, pid);
		streams.push({ ...stream, pid });
	}

	// A clock on the PID of the tables would go where they are replaced.
	const isOnTables = ({ pcrPid, pmtPid }: Program) => pcrPid === pmtPid || pcrPid === PAT_PID;
	if (isOnTables(segment) || isOnTables(reference.program)) return null;

	// The clock comes on the stream that the first tables name for it, or on a
	// PID of its own on both sides.
	const isListed = (program: Program) => program.streams.some(({ pid }) => pid === program.pcrPid);
	if (!isListed(segment) && !isListed(reference.program)) {
		if ((segment.pcrPid === NULL_PID) !== (pcrPid === NULL_PID)) return null;
		pids.set(segment.pcrPid, pcrPid);
	}
	if (pids.get(segment.pcrPid) !== pcrPid) return null;

	const program = { ...reference.program, streams };
	const extended = { program, pat: reference.pat, pmt };
	return { reference: added.length > 0 ? extended : reference, pids, leavesOut };
}
