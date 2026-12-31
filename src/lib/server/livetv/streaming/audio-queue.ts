/**
 * Sound that is loaded and waits for its pictures
 *
 * What belongs together is told by the time stamps, which both have from the same
 * clock. Where the clock jumps, as before and after an advertisement, the
 * discontinuity sequence numbers of the playlists tell the two sides apart. They
 * have to be the same in both playlists (RFC 8216, 6.2.4) and are taken at their
 * word: sound with another number is not used, however well its times fit.
 */

import type { AudioSegment, AudioUnit } from './audio-segment.js';
import {
	addTicks,
	concatBytes,
	ticksBetween,
	TICKS_PER_SECOND,
	type StreamFormat
} from './mpeg-ts.js';

/** The sound may end this long before the pictures without more being needed */
const SPARE_TICKS = TICKS_PER_SECOND / 10;
/** Sound that comes this late still goes out, in front of the next picture */
const LATE_TICKS = TICKS_PER_SECOND / 5;
/** Times further apart than this belong to different stretches of the clock */
const FAR_TICKS = 60 * TICKS_PER_SECOND;
const MAX_FAR_SEGMENTS = 5;
/** Three times what a minute of the richest sound in use takes (640 kbit/s) */
const MAX_HELD_BYTES = 16 * 1024 * 1024;

/** The pictures of a video segment, by the times at which they are decoded */
export interface VideoSpan {
	start: number;
	end: number;
	/** Discontinuity sequence number, when the playlist gives one */
	discontinuity?: number;
	/** The clock can be another one than that of the pictures before */
	startsStretch?: boolean;
}

export interface LoadedAudio extends AudioSegment {
	sequence: number;
	discontinuity?: number;
}

export class AudioQueue {
	/** In playlist order; units that were taken are gone */
	private segments: LoadedAudio[] = [];
	/** What came in last since the last pictures, kept or not */
	private newest: LoadedAudio | null = null;
	private lastSpan: VideoSpan | null = null;
	private lastFormat: StreamFormat | null = null;

	get isEmpty(): boolean {
		return this.segments.length === 0;
	}

	/** What kind of sound it is; null until some was added */
	get format(): StreamFormat | null {
		return this.lastFormat;
	}

	add(segment: LoadedAudio): void {
		this.lastFormat ??= segment.format;
		this.newest = segment;
		const next = this.segments.findIndex(({ sequence }) => sequence > segment.sequence);
		this.segments.splice(next === -1 ? this.segments.length : next, 0, segment);

		for (const [index, after] of this.segments.entries()) {
			const before = this.segments[index - 1];
			if (!before?.open || before.sequence + 1 !== after.sequence) continue;
			const last = before.units[before.units.length - 1];
			last.packets = concatBytes([last.packets, after.lead]);
			before.open = false;
		}
		let held = this.segments.reduce((bytes, kept) => bytes + bytesOf(kept), 0);
		while (held > MAX_HELD_BYTES) held -= bytesOf(this.segments.shift()!);
	}

	/**
	 * Drop what ends before these pictures begin.
	 *
	 * @returns Whether there was any
	 */
	dropPast(span: VideoSpan): boolean {
		const { length } = this.segments;
		this.segments = this.segments.filter(
			(segment) => numberedApart(segment, span) > 0 || !this.endsBefore(segment, span)
		);
		return this.segments.length < length;
	}

	clear(): void {
		this.segments = [];
		this.newest = null;
		this.lastSpan = null;
	}

	/** Whether the sound for these pictures is there up to the last one. */
	covers(span: VideoSpan): boolean {
		return this.segments.some((segment) => {
			const place = this.placeOf(segment, span);
			// Once the sound is on the next stretch, no more comes for this one.
			if (place === 'later') return true;
			return place === 'here' && ticksBetween(span.end, this.endOf(segment)) >= -SPARE_TICKS;
		});
	}

	/** Whether the only sound of the time of these pictures has another number. */
	isMisnumbered(span: VideoSpan): boolean {
		if (this.segments.some((segment) => this.placeOf(segment, span) === 'here')) return false;
		return this.segments.some(({ units, end }) => {
			const begins = ticksBetween(span.start, units[0].time);
			const ends = ticksBetween(span.start, end);
			// Neighbours overlap a little, as sound and picture are never cut alike.
			const together = Math.min(ends, ticksBetween(span.start, span.end)) - Math.max(begins, 0);
			return together > LATE_TICKS;
		});
	}

	/** Whether new sound came in that ends at most so long before the pictures do. */
	isWithin(ticks: number, span: VideoSpan): boolean {
		if (!this.newest || numberedApart(this.newest, span) < 0) return false;
		const ahead = ticksBetween(span.end, this.newest.end);
		return ahead >= -ticks && ahead <= FAR_TICKS;
	}

	/**
	 * Whether the pictures begin before the sound does. The span tells when they are
	 * decoded; they are shown a little later, and that is when their sound starts.
	 */
	beginsAfter(span: VideoSpan): boolean {
		const first = this.segments.find((segment) => this.placeOf(segment, span) === 'here');
		if (!first) return false;
		return ticksBetween(this.startFor(span), first.units[0].time) > SPARE_TICKS;
	}

	/** Take out the sound for these pictures. Older sound is dropped. */
	take(span: VideoSpan): AudioUnit[] {
		const start = this.startFor(span);
		const places = this.segments.map((segment) => this.placeOf(segment, span));
		const taken: AudioUnit[] = [];
		for (const [index, segment] of this.segments.entries()) {
			if (places[index] !== 'here') continue;
			const { units } = segment;
			const whole = this.isOpen(segment) ? units.length - 1 : units.length;
			let count = 0;
			while (count < whole && ticksBetween(span.end, units[count].time) <= 0) count++;
			for (const unit of units.splice(0, count)) {
				if (ticksBetween(start, unit.time) < 0) continue;
				taken.push(unit);
				this.lastFormat = segment.format;
			}
		}
		// The clock of the sound may have jumped ahead of the pictures, so what is far
		// off can still be of use, but not when the sound after it fits again.
		const oldest = Math.max(places.lastIndexOf('here'), places.length - MAX_FAR_SEGMENTS);
		this.segments = this.segments.filter((segment, index) => {
			if (segment.units.length === 0) return false;
			return places[index] === 'far' ? index >= oldest : places[index] !== 'past';
		});
		this.lastSpan = span;
		this.newest = null;
		return taken;
	}

	/** Whether these pictures follow the ones before on the same clock. */
	private goesOn(span: VideoSpan): boolean {
		if (!this.lastSpan || this.lastSpan.discontinuity !== span.discontinuity) return false;
		const gap = ticksBetween(this.lastSpan.end, span.start);
		// The rest of the sound of another stretch would bring its old times along.
		return gap >= 0 && gap <= (span.startsStretch ? LATE_TICKS : FAR_TICKS);
	}

	/** From when on sound may go out with these pictures. */
	private startFor(span: VideoSpan): number {
		return this.goesOn(span) ? addTicks(this.lastSpan!.end, -LATE_TICKS) : span.start;
	}

	private placeOf(segment: LoadedAudio, span: VideoSpan): 'past' | 'here' | 'later' | 'far' {
		const apart = numberedApart(segment, span);
		if (apart !== 0) return apart < 0 ? 'past' : 'later';
		if (this.endsBefore(segment, span)) return 'past';
		return ticksBetween(span.end, segment.units[0].time) > FAR_TICKS ? 'far' : 'here';
	}

	private endsBefore(segment: LoadedAudio, span: VideoSpan): boolean {
		return ticksBetween(this.startFor(span), segment.end) < 0;
	}

	private isOpen(segment: LoadedAudio): boolean {
		return segment.open && segment === this.segments.at(-1);
	}

	/** Up to where a segment can be sent now. */
	private endOf(segment: LoadedAudio): number {
		return this.isOpen(segment) ? segment.units[segment.units.length - 1].time : segment.end;
	}
}

/** How many discontinuities lie between two segments, as far as both are numbered. */
function numberedApart(segment: LoadedAudio, span: VideoSpan): number {
	if (segment.discontinuity === undefined || span.discontinuity === undefined) return 0;
	return segment.discontinuity - span.discontinuity;
}

function bytesOf({ units }: LoadedAudio): number {
	return units.reduce((bytes, { packets }) => bytes + packets.length, 0);
}
