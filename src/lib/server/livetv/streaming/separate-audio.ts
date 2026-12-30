/**
 * Sound that an HLS channel publishes apart from its pictures
 *
 * The variant of a master playlist can name a group of audio renditions
 * (`EXT-X-MEDIA:TYPE=AUDIO`), each with a playlist of its own. HLS players read
 * both playlists. A media server gets one MPEG-TS stream, so the sound has to be
 * put into it here.
 *
 * Both renditions share one clock (RFC 8216, 6.2.4), and no time stamps are changed
 * here: sound and picture cannot drift apart, and playlists that begin at different
 * times do no harm. ProgramTimeline moves both by the same offset afterwards.
 * Until the later one of the two begins, sound that is too early is dropped, and
 * pictures that are too early go out without sound.
 *
 * The picture waits for the sound, but each time only for so long. When the sound
 * fails, stands still or takes longer, the picture goes on alone until there is
 * sound again.
 */

import { createChildLogger } from '#lib/logging/index.js';
import { AudioJoiner, readPictures } from './audio-joiner.js';
import { AudioQueue, type VideoSpan } from './audio-queue.js';
import { readAudioSegment } from './audio-segment.js';
import { TICKS_PER_SECOND } from './mpeg-ts.js';
import { parseHlsAttributes } from './segment-encryption.js';

const logger = createChildLogger({ module: 'SeparateAudio', logDomain: 'livetv' as const });

/** Assumed until the playlist of the sound tells */
const DEFAULT_TARGET_SECONDS = 6;
/** What a playlist says is taken for true only between these: waits depend on it */
const MIN_TARGET_SECONDS = 1;
const MAX_TARGET_SECONDS = 15;
const MIN_REFRESH_MS = 2_000;
/** A list this many target durations old may name segments that are gone */
const OLD_LIST_TARGET_DURATIONS = 2;
/** How long the picture waits when nothing new comes */
const PATIENCE_TARGET_DURATIONS = 1.5;
const MIN_PATIENCE_MS = 5_000;
/** The longest wait for the sound of one video segment, whatever keeps coming */
const MAX_WAIT_MS = 15_000;
/** The same for the first one, as media servers give up on a channel that does not start */
const MAX_FIRST_WAIT_MS = 9_000;
/** Failures in a row after which the picture does not wait any longer */
const MAX_FAILURES = 2;
const SEGMENT_ATTEMPTS = 2;
/** A list can name a segment a moment before its server has it */
const SEGMENT_RETRY_MS = 1_000;

export interface AudioPlaylistSegment {
	sequence: number;
	/** In seconds */
	duration: number;
	/** Discontinuity sequence number, when the playlist gives one */
	discontinuity?: number;
}

/** How to ask for the sound */
export interface AudioSource<Segment extends AudioPlaylistSegment> {
	readPlaylist(
		signal: AbortSignal
	): Promise<{ segments: Segment[]; targetDuration: number; ended: boolean }>;
	readSegment(segment: Segment, signal: AbortSignal): Promise<Uint8Array>;
}

/** Where a video segment stands in its playlist */
export interface VideoPlace {
	discontinuity?: number;
	/** Its clock can be another one than that of the segment before */
	startsStretch?: boolean;
	/** From its start to the end of the playlist */
	secondsToEnd: number;
}

/**
 * The address of the sound for a variant: of the renditions in its group the
 * default one, or else one that players may choose, or else the first.
 *
 * @returns null when that rendition has no playlist: its sound is in the variant
 */
export function findAudioPlaylist(masterPlaylist: string, groupId: string): string | null {
	const renditions = masterPlaylist
		.split('\n')
		.map((line) => line.trim())
		.filter((line) => line.startsWith('#EXT-X-MEDIA:'))
		.map(parseHlsAttributes)
		.filter((media) => media.get('TYPE') === 'AUDIO' && media.get('GROUP-ID') === groupId);
	const chosen =
		renditions.find((media) => media.get('DEFAULT') === 'YES') ??
		renditions.find((media) => media.get('AUTOSELECT') === 'YES') ??
		renditions[0];
	return chosen?.get('URI') || null;
}

/** Loads the sound of one source and puts it into the video segments. */
export class SeparateAudio<Segment extends AudioPlaylistSegment> {
	private readonly closing = new AbortController();
	private readonly signal: AbortSignal;
	private readonly queue = new AudioQueue();
	private readonly joiner = new AudioJoiner();
	/** Listed and not asked for yet */
	private listed: Segment[] = [];
	/** Listed before the place where loading began, for when that was too late */
	private earlier: Segment[] = [];
	private lastSequence = -1;
	private listEnded = false;
	private listReadAt = 0;
	private targetMs = DEFAULT_TARGET_SECONDS * 1000;
	/** In a row */
	private failures = 0;
	private lastError: string | null = null;
	private loadedCount = 0;
	private loading: Promise<void> | null = null;
	private place: VideoPlace = { secondsToEnd: 0 };
	/** A video segment went out */
	private hasBegun = false;
	/** Known only once the video segment is there */
	private span: VideoSpan | null = null;
	/** The picture goes on without waiting */
	private isMissing = false;
	/** The pictures turned out to come with sound of their own */
	private isNeedless = false;
	/** Told once, as these go on for as long as the channel does */
	private readonly told = new Set<string>();

	constructor(
		private readonly lineupItemId: string,
		private source: AudioSource<Segment>,
		signal: AbortSignal
	) {
		this.signal = AbortSignal.any([signal, this.closing.signal]);
	}

	/** Go on with another address of the same sound. */
	moveTo(source: AudioSource<Segment>): void {
		this.source = source;
		this.listed = [];
		this.listEnded = false;
		this.listReadAt = 0;
	}

	/** Look for the place in the playlist anew, as the source counts from the start again. */
	restart(): void {
		this.queue.clear();
		this.listed = [];
		this.listEnded = false;
		this.lastSequence = -1;
		this.failures = 0;
		this.isMissing = false;
	}

	/** Drop the request under way. */
	close(): void {
		this.closing.abort();
	}

	/** Start to load what a video segment needs while that one is loading itself. */
	prepare(place: VideoPlace): void {
		if (this.isNeedless || !this.queue.isEmpty) return;
		this.place = place;
		this.span = null;
		void this.startLoading();
	}

	/**
	 * Put the sound into a video segment, and wait for it if need be.
	 *
	 * @returns The segment as it came when it has sound already, or none was found
	 */
	async addTo(video: Uint8Array, place: VideoPlace): Promise<Uint8Array> {
		const pictures = readPictures(video);
		const waitsUntil = Date.now() + (this.hasBegun ? MAX_WAIT_MS : MAX_FIRST_WAIT_MS);
		this.hasBegun = true;
		this.isNeedless = pictures?.hasAudio ?? false;
		if (!pictures || this.isNeedless) return video;

		const { start, end } = pictures;
		const { discontinuity, startsStretch } = place;
		const span = { start, end, discontinuity, startsStretch };
		this.place = place;
		this.span = span;
		await this.waitForSound(span, waitsUntil);
		if (this.queue.isMisnumbered(span)) {
			this.warnOnce(
				'Sound of the right time has another discontinuity number than the picture and is not used: ' +
					'its playlist counts differently, or starts later'
			);
		}
		const units = this.queue.take(span);
		this.earlier = [];
		// The tables name the sound also while it is missing: players look at the
		// streams once, and would not find it when it comes back.
		if (!this.queue.format) return video;
		const joined = this.joiner.join(video, pictures, units, this.queue.format);
		if (joined === video) {
			this.warnOnce(
				'A video segment has too many program tables or no free PID, and gets no sound'
			);
		}
		return joined;
	}

	private warnOnce(message: string): void {
		if (this.told.has(message)) return;
		this.told.add(message);
		logger.warn({ lineupItemId: this.lineupItemId }, `[SeparateAudio] ${message}`);
	}

	private async waitForSound(span: VideoSpan, waitsUntil: number): Promise<void> {
		const patience = Math.max(PATIENCE_TARGET_DURATIONS * this.targetMs, MIN_PATIENCE_MS);
		const closeTicks = (MAX_WAIT_MS * TICKS_PER_SECOND) / 1000;
		let giveUpAt = Math.min(Date.now() + patience, waitsUntil);

		while (!this.isLoaded()) {
			const loading = this.startLoading();
			// Once the sound is this close again, waiting for it helps.
			if (this.isMissing && !this.queue.isWithin(closeTicks, span)) return;

			const loadedCount = this.loadedCount;
			await waitUpTo(giveUpAt - Date.now(), this.signal, loading);
			if (this.signal.aborted) return;
			if (this.loadedCount > loadedCount) {
				giveUpAt = Math.min(Date.now() + patience, waitsUntil);
			}
			if (this.isLoaded() || (this.failures < MAX_FAILURES && Date.now() < giveUpAt)) continue;

			// Sound that is there but not used has a warning of its own.
			if (!this.isMissing && !this.queue.isMisnumbered(span)) {
				logger.warn(
					{ lineupItemId: this.lineupItemId, error: this.lastError ?? 'Nothing new came' },
					'[SeparateAudio] The sound is missing, going on with the picture alone'
				);
			}
			this.isMissing = true;
			return;
		}
		if (this.isMissing) {
			this.isMissing = false;
			logger.info({ lineupItemId: this.lineupItemId }, '[SeparateAudio] The sound is back');
		}
	}

	/** Whether what the pictures need is there, or will never be. */
	private isLoaded(): boolean {
		if (!this.span) return !this.queue.isEmpty;
		if (this.needsEarlier(this.span)) return false;
		return this.queue.covers(this.span) || (this.listEnded && this.listed.length === 0);
	}

	private needsEarlier(span: VideoSpan): boolean {
		return this.earlier.length > 0 && this.queue.beginsAfter(span);
	}

	/** One request at a time: a slow one goes on while the picture does. */
	private startLoading(): Promise<void> {
		this.loading ??= this.load().finally(() => {
			this.loading = null;
		});
		return this.loading;
	}

	/** Load what is wanted, as far as it is listed. What goes wrong is counted, not thrown. */
	private async load(): Promise<void> {
		try {
			const isOld = Date.now() - this.listReadAt > OLD_LIST_TARGET_DURATIONS * this.targetMs;
			if (this.listed.length === 0 || isOld) await this.readPlaylist();
			while (!this.signal.aborted && !this.isLoaded()) {
				const segment =
					this.span && this.needsEarlier(this.span) ? this.earlier.pop() : this.nextListed();
				if (!segment) return;
				await this.loadSegment(segment);
			}
		} catch (error) {
			if (this.signal.aborted) return;
			this.failures++;
			this.lastError = error instanceof Error ? error.message : String(error);
			logger.debug(
				{ lineupItemId: this.lineupItemId, error: this.lastError },
				'[SeparateAudio] Loading the sound failed'
			);
		}
	}

	private async readPlaylist(): Promise<void> {
		const refreshMs = Math.max(this.targetMs / 2, MIN_REFRESH_MS);
		await waitUpTo(this.listReadAt + refreshMs - Date.now(), this.signal);
		if (this.signal.aborted) return;
		this.listReadAt = Date.now();
		const { segments, targetDuration, ended } = await this.source.readPlaylist(this.signal);
		const targetSeconds = Math.max(targetDuration, MIN_TARGET_SECONDS);
		this.targetMs = Math.min(targetSeconds, MAX_TARGET_SECONDS) * 1000;

		const newest = segments.at(-1)?.sequence ?? this.lastSequence;
		if (newest < this.lastSequence - segments.length) this.restart();
		this.listEnded = ended;
		if (this.lastSequence === -1) {
			const first = placeFromEnd(segments, this.place.secondsToEnd);
			this.listed = segments.slice(first);
			// Beyond a discontinuity the clock is another one.
			this.earlier = segments
				.slice(0, first)
				.filter(({ discontinuity }) => discontinuity === segments[first]?.discontinuity);
		} else {
			this.listed = segments.filter(({ sequence }) => sequence > this.lastSequence);
		}
	}

	private nextListed(): Segment | undefined {
		const segment = this.listed.shift();
		if (segment) this.lastSequence = segment.sequence;
		return segment;
	}

	/** Load one segment. One that fails is not asked for again later. */
	private async loadSegment(segment: Segment): Promise<void> {
		const data = await this.readSegment(segment);
		const { sequence, discontinuity } = segment;
		this.queue.add({ ...readAudioSegment(data), sequence, discontinuity });
		// What is older still would not be of use either.
		if (this.span && this.queue.dropPast(this.span)) this.earlier = [];
		this.loadedCount++;
		this.failures = 0;
		this.lastError = null;
	}

	private async readSegment(segment: Segment): Promise<Uint8Array> {
		for (let attempt = 1; ; attempt++) {
			try {
				return await this.source.readSegment(segment, this.signal);
			} catch (error) {
				if (this.signal.aborted || attempt === SEGMENT_ATTEMPTS) throw error;
				await waitUpTo(SEGMENT_RETRY_MS, this.signal);
			}
		}
	}
}

/** The segment that starts closest to so many seconds before the end. */
function placeFromEnd(segments: AudioPlaylistSegment[], seconds: number): number {
	let first = Math.max(segments.length - 1, 0);
	let secondsToEnd = segments[first]?.duration ?? 0;
	while (first > 0 && secondsToEnd + segments[first - 1].duration / 2 < seconds) {
		first--;
		secondsToEnd += segments[first].duration;
	}
	return first;
}

/** Wait for some work, or just wait, but not longer than this. */
function waitUpTo(ms: number, signal: AbortSignal, work?: Promise<void>): Promise<void> {
	if (signal.aborted || ms <= 0) return Promise.resolve();
	return new Promise((resolve) => {
		const done = () => {
			clearTimeout(timer);
			signal.removeEventListener('abort', done);
			resolve();
		};
		const timer = setTimeout(done, ms);
		signal.addEventListener('abort', done, { once: true });
		void work?.then(done);
	});
}
