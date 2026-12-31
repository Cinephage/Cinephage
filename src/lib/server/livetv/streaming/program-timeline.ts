/**
 * Keeps one timeline for a whole transport stream that is put together from HLS
 * segments.
 *
 * A playlist marks with `EXT-X-DISCONTINUITY` where a stretch with another clock
 * begins: advertisements that are inserted by the server start theirs anew, and so
 * does a backup source. Readers cope with such jumps more or less well. So all times
 * of a stretch are moved by one offset, which lets its pictures and sounds follow on
 * those that were sent before. Nothing but the times is changed.
 */

import { createChildLogger } from '#lib/logging/index.js';
import {
	addTicks,
	clockReferenceAt,
	isAudio,
	isScrambled,
	isVideo,
	moveClockReference,
	moveTime,
	pesTimesAt,
	readProgram,
	readTime,
	ticksBetween,
	TICKS_PER_SECOND,
	TS_PACKET_BYTES,
	tsPackets,
	type StreamFormat
} from './mpeg-ts.js';

const logger = createChildLogger({ module: 'ProgramTimeline', logDomain: 'livetv' as const });

const NULL_PID = 0x1fff;
/** What comes less often has no duration to go by: it is sparse, or there was a gap */
const MAX_STEP_TICKS = TICKS_PER_SECOND;
/** From so many of the last steps the duration of a unit is told */
const STEPS_KEPT = 8;
/** Gaps up to this do no harm: a stretch that follows as closely keeps the offset */
const CLOSE_TICKS = TICKS_PER_SECOND / 10;
/**
 * A stream that is missing in so many segments in a row is forgotten: times can
 * only be compared within half the range of the clock, which is 13 hours.
 */
const MAX_SEGMENTS_MISSED = 10;
/** Up to the PTS and the DTS */
const MAX_HEADER_BYTES = 19;
const TIME_BYTES = 5;

const NOT_MOVED =
	'The times of a segment cannot be read, or it has none to go by: sent as it is, though its clock is another one';
const CUT = 'A segment ends within a PES header, whose times stay as they are';

/** null for metadata, subtitles and the like */
type Kind = 'picture' | 'sound' | null;

/** The earliest time and the latest one */
interface Span {
	first: number;
	last: number;
}

/** The times of one stream */
interface StreamTimes {
	kind: Kind;
	/** Times of decoding; those of presentation where there are no others */
	decoded: Span;
	/** Pictures are shown in another order than they are decoded in, and later */
	presented: Span;
	/** Between the times of decoding of the last units */
	steps: number[];
}

/** A stream as it was sent */
interface SentStream extends StreamTimes {
	/** Also in the stretch that was sent last, not only in one before it */
	isInLastStretch: boolean;
	segmentsMissed: number;
}

/** What a segment says about time, and where */
interface SegmentTimes {
	streams: Map<number, StreamTimes>;
	/** The offsets of the clock references */
	clocks: number[];
	/** The offsets of the five bytes of each PTS and DTS */
	stamps: number[][];
	/** A PES packet starts in a scrambled packet, where its times cannot be reached */
	isScrambled: boolean;
	/** The segment ends within a PES header */
	isCut: boolean;
}

/** Where a stream ends, or all streams of a kind as if they were one */
interface End {
	/** Decoding time of the last unit */
	last: number;
	/** When the last unit is over */
	decoded: number;
	presented: number;
}

type Start = Pick<End, 'decoded' | 'presented'>;

/** What was sent, and what follows on it */
interface Joint {
	before: End;
	after: Start;
}

/** One for each response. */
export class ProgramTimeline {
	/** The streams sent, by PID, in the times that they were sent with */
	private readonly sent = new Map<number, SentStream>();
	/** What the last program map says: a segment need not have one */
	private kinds = new Map<number, Kind>();
	/** What is added to the times of the stretch */
	private offset = 0;
	private isStarting = false;
	private readonly warnings = new Set<string>();

	constructor(private readonly lineupItemId: string) {}

	/** The next segment can have another clock than the ones before. */
	startStretch(): void {
		this.isStarting = true;
	}

	/** Whether the next segment is the first of a stretch */
	get startsStretch(): boolean {
		return this.isStarting;
	}

	/** Something else was sent, of which the times are not known: begin anew. */
	reset(): void {
		this.sent.clear();
		this.offset = 0;
		this.isStarting = false;
	}

	/**
	 * Put the next segment of the response on the timeline.
	 *
	 * @returns The segment itself as long as its times are right
	 */
	apply(segment: Uint8Array): Uint8Array {
		this.kinds = kindsIn(segment) ?? this.kinds;
		const times = readTimes(segment, this.kinds);
		const isJoining = this.isStarting && this.sent.size > 0;
		const hasNothingToGoBy = isJoining && times.streams.size === 0;
		if (hasNothingToGoBy || (times.isScrambled && (isJoining || this.offset !== 0))) {
			// The stretch begins with the next segment then.
			if (times.isScrambled || times.clocks.length > 0) this.warn(NOT_MOVED);
			return segment;
		}

		if (isJoining) this.offset = this.offsetFor(times.streams);
		this.note(times.streams);
		this.isStarting = false;
		if (this.offset === 0) return segment;

		if (times.isCut) this.warn(CUT);
		const output = segment.slice();
		for (const at of times.clocks) moveClockReference(output, at, this.offset);
		for (const at of times.stamps) moveTime(output, at, this.offset);
		return output;
	}

	/**
	 * The smallest offset with which nothing starts before that ended which it follows.
	 * Where the clock goes on, that is the one so far, whatever the order of the
	 * pictures: a mark can stand between pictures that are shown the other way round.
	 */
	private offsetFor(streams: Map<number, StreamTimes>): number {
		const joints = this.jointsWith(streams);
		const decoded = latest(
			joints.map(({ before, after }) => addTicks(before.decoded, -after.decoded))
		);
		const goesOn = joints.every(
			({ before, after }) => ticksBetween(before.last, addTicks(after.decoded, this.offset)) > 0
		);
		if (goesOn && ticksBetween(decoded, this.offset) <= CLOSE_TICKS) return this.offset;

		const presented = joints.map(({ before, after }) =>
			addTicks(before.presented, -after.presented)
		);
		return presented.reduce((one, other) => latest([one, other]), decoded);
	}

	/**
	 * What follows on what. Pictures and sounds alone decide where there are any on
	 * both sides: the times between metadata or subtitles are no durations, and a gap
	 * in the picture is worse than some metadata that comes twice at a time.
	 */
	private jointsWith(streams: Map<number, StreamTimes>): Joint[] {
		const joints: Joint[] = [];
		const others: Joint[] = [];
		/** The kinds that go on from the stretch just before */
		const joined = new Set<Kind>();
		for (const [pid, after] of streams) {
			const before = this.sent.get(pid);
			// Metadata can have had a clock of its own.
			if (!before || before.kind !== after.kind) continue;
			const joint = { before: endOf(before), after: startOf(after) };
			if (after.kind) joints.push(joint);
			if (!before.isInLastStretch) continue;
			if (after.kind) joined.add(after.kind);
			else others.push(joint);
		}

		// A stretch that did not fit into the layout has other PIDs: what comes next goes
		// on after it, not where the same PIDs ended before it.
		const join = (isWanted: (kind: Kind) => boolean) => {
			const ends = [...this.sent.values()].filter(({ kind }) => isWanted(kind));
			const starts = [...streams.values()].filter(({ kind }) => isWanted(kind));
			if (ends.length === 0 || starts.length === 0) return false;
			joints.push({ before: lastOf(ends), after: firstOf(starts) });
			return ends.some(({ isInLastStretch }) => isInLastStretch);
		};
		const goOn = (['picture', 'sound'] as const).map(
			(wanted) => joined.has(wanted) || join((kind) => kind === wanted)
		);
		if (!goOn.includes(true)) join((kind) => kind !== null);
		if (joints.length > 0) return joints;
		if (others.length > 0) return others;
		join(() => true);
		return joints;
	}

	private note(streams: Map<number, StreamTimes>): void {
		if (streams.size === 0) return;
		for (const [pid, sent] of this.sent) {
			if (this.isStarting) sent.isInLastStretch = false;
			if (++sent.segmentsMissed > MAX_SEGMENTS_MISSED) this.sent.delete(pid);
		}
		for (const [pid, { kind, decoded, presented, steps }] of streams) {
			const before = this.sent.get(pid);
			const goesOn = before && !this.isStarting;
			const all = goesOn ? [...before.steps] : [];
			if (goesOn) {
				addStep(all, ticksBetween(before.decoded.last, addTicks(decoded.first, this.offset)));
			}
			for (const step of steps) addStep(all, step);
			this.sent.set(pid, {
				kind,
				decoded: moved(decoded, this.offset, before?.decoded),
				presented: moved(presented, this.offset, before?.presented),
				steps: all,
				isInLastStretch: true,
				segmentsMissed: 0
			});
		}
	}

	/** Once for each response and each kind of trouble */
	private warn(message: string): void {
		if (this.warnings.has(message)) return;
		this.warnings.add(message);
		logger.warn({ lineupItemId: this.lineupItemId }, `[ProgramTimeline] ${message}`);
	}
}

/** The times as sent. The last picture that is shown can be in the segment before. */
function moved({ first, last }: Span, offset: number, before?: Span): Span {
	const span = { first: addTicks(first, offset), last: addTicks(last, offset) };
	if (before && isLittleBack(ticksBetween(before.last, span.last))) span.last = before.last;
	return span;
}

/** Units need not be in the order of their times; what goes back further is another clock. */
const isLittleBack = (step: number) => step <= 0 && step >= -MAX_STEP_TICKS;

/**
 * Of the last unit, as far as it can be told; never 0. Units of sound change in
 * length, and sound that overlaps is worse than a short gap: so the longest step
 * counts. But a long one of more than twice the usual one is a hole in the stream,
 * which would come a second time here. Of two, the shorter one is the usual one:
 * holes are more common than units that long.
 */
function durationOf({ steps }: SentStream): number {
	const middle = steps.length > 2 ? steps.length >> 1 : 0;
	const usual = steps.toSorted((one, other) => one - other)[middle];
	const durations = steps.filter((step) => step <= Math.max(CLOSE_TICKS, 2 * usual));
	return Math.max(1, ...durations);
}

function endOf(stream: SentStream): End {
	const duration = durationOf(stream);
	return {
		last: stream.decoded.last,
		decoded: addTicks(stream.decoded.last, duration),
		presented: addTicks(stream.presented.last, duration)
	};
}

const startOf = ({ decoded, presented }: StreamTimes): Start => ({
	decoded: decoded.first,
	presented: presented.first
});

/** One for all: as many PIDs as fit into a segment must not be paired one by one. */
function lastOf(streams: SentStream[]): End {
	const ends = streams.map(endOf);
	return {
		last: latest(ends.map(({ last }) => last)),
		decoded: latest(ends.map(({ decoded }) => decoded)),
		presented: latest(ends.map(({ presented }) => presented))
	};
}

function firstOf(streams: StreamTimes[]): Start {
	const starts = streams.map(startOf);
	return {
		decoded: earliest(starts.map(({ decoded }) => decoded)),
		presented: earliest(starts.map(({ presented }) => presented))
	};
}

function latest(times: number[]): number {
	return times.reduce((one, other) => (ticksBetween(one, other) > 0 ? other : one));
}

function earliest(times: number[]): number {
	return times.reduce((one, other) => (ticksBetween(one, other) < 0 ? other : one));
}

function addStep(steps: number[], step: number): void {
	if (step <= 0 || step > MAX_STEP_TICKS) return;
	steps.push(step);
	if (steps.length > STEPS_KEPT) steps.shift();
}

/** What the streams of the program map are; null when the segment has none. */
function kindsIn(segment: Uint8Array): Map<number, Kind> | null {
	const program = readProgram(segment);
	if (!program) return null;
	const kindOf = (stream: StreamFormat) =>
		isVideo(stream) ? 'picture' : isAudio(stream) ? 'sound' : null;
	return new Map(program.streams.map((stream) => [stream.pid, kindOf(stream)]));
}

/**
 * What a PID is that no program map names, as when the response starts within a
 * segment: its stream id tells. AC-3 and the like share theirs with subtitles and
 * have to be named, or they count as neither.
 */
function kindOfId(streamId: number): Kind {
	if (streamId >= 0xe0 && streamId <= 0xef) return 'picture';
	return streamId >= 0xc0 && streamId <= 0xdf ? 'sound' : null;
}

function readTimes(segment: Uint8Array, kinds: Map<number, Kind>): SegmentTimes {
	const times: SegmentTimes = {
		streams: new Map(),
		clocks: [],
		stamps: [],
		isScrambled: false,
		isCut: false
	};
	/** PES headers that go on in another packet: where their bytes are so far, by PID */
	const open = new Map<number, number[]>();

	for (const { offset, pid, starts, payload } of tsPackets(segment)) {
		if (pid === NULL_PID) continue;
		const clock = clockReferenceAt(segment, offset);
		if (clock !== null) times.clocks.push(clock);

		const end = offset + TS_PACKET_BYTES;
		if (payload === end) continue;
		const places = starts ? [] : open.get(pid);
		if (!places) continue;
		if (isScrambled(segment, offset)) {
			times.isScrambled = true;
			continue;
		}

		for (let at = payload; at < end && places.length < MAX_HEADER_BYTES; at++) places.push(at);
		const header = Uint8Array.from(places, (at) => segment[at]);
		const found = pesTimesAt(header);
		if (!found) {
			open.set(pid, places);
			continue;
		}
		open.delete(pid);
		if (found.length === 0) continue;
		for (const at of found) times.stamps.push(places.slice(at, at + TIME_BYTES));
		// The DTS comes after the PTS.
		const presented = readTime(header, found[0]);
		const decoded = readTime(header, found[found.length - 1]);
		const stream = times.streams.get(pid);
		if (stream) {
			addStep(stream.steps, extend(stream.decoded, decoded));
			extend(stream.presented, presented);
			continue;
		}
		const named = kinds.get(pid);
		times.streams.set(pid, {
			kind: named === undefined ? kindOfId(header[3]) : named,
			decoded: { first: decoded, last: decoded },
			presented: { first: presented, last: presented },
			steps: []
		});
	}
	times.isCut = open.size > 0;
	return times;
}

/** @returns The step from the last time so far */
function extend(span: Span, time: number): number {
	if (isLittleBack(ticksBetween(span.first, time))) span.first = time;
	const step = ticksBetween(span.last, time);
	if (!isLittleBack(step)) span.last = time;
	return step;
}
