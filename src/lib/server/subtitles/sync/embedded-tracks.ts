/**
 * Embedded subtitle tracks as a sync reference.
 *
 * A subtitle track muxed into the video was timed against that exact video,
 * so its cue times are a far better reference than speech detected in the
 * audio: they hold through music, effects and a different cut, and they let
 * the engine align piece by piece. Text tracks (SRT, ASS, WebVTT) are read as
 * subtitles; image tracks (Blu-ray PGS, DVD, DVB) need no OCR, only the
 * display times of their packets.
 */

import { execFile } from 'node:child_process';
import { extname } from 'node:path';
import { promisify } from 'node:util';

import { createChildLogger } from '#lib/logging/index.js';
import { normalizeLanguageTag } from '#lib/server/languages/normalize.js';
import {
	getSubtitleStreams,
	runFFprobe,
	type FFprobeOutput,
	type FFprobeStream
} from '#lib/server/library/ffprobe.js';
import { IndexedSubtitleReader } from '#lib/server/playback/mkv-subtitles.js';
import { classifySubtitleTrack } from '../embedded/track-flags.js';
import { videoReadTimeoutMs, withVideoRead } from '../video-reads.js';
import { parseSubtitleToSpans } from './parsers.js';
import { createTimeSpan, type TimeSpan } from './types.js';

const logger = createChildLogger({ module: 'SubtitleSyncEngine', logDomain: 'subtitles' });
const execFileAsync = promisify(execFile);

const TEXT_CODECS = new Set(['subrip', 'srt', 'ass', 'ssa', 'webvtt', 'mov_text', 'text']);
const IMAGE_CODECS = new Set(['hdmv_pgs_subtitle', 'dvd_subtitle', 'dvb_subtitle']);

/** Image packets at or under this size only clear the screen (PGS "end of display" sets). */
const CLEAR_PACKET_MAX_BYTES = 100;
/** Display length for an image packet with neither a duration nor a following packet. */
const LAST_IMAGE_CUE_MS = 3_000;
/** Longest an image cue is assumed to stay on screen when nothing closes it. */
const MAX_IMAGE_CUE_MS = 10_000;

/** A track needs this many cues to be a reference at all. */
const MIN_REFERENCE_CUES = 20;
/** ...and at least this share of the subtitle's own cues (a forced track has a handful). */
const MIN_REFERENCE_CUE_SHARE = 0.25;
/** An extraction may read the whole file: try at most this many tracks. */
const MAX_TRACK_ATTEMPTS = 2;

const EXTRACTION_TIMEOUT_MS = 300_000;
const EXTRACTION_MAX_BUFFER = 64 * 1024 * 1024;

export interface EmbeddedSubtitleTrack {
	/** Absolute stream index in the container */
	index: number;
	codec: string;
	kind: 'text' | 'image';
	/** Canonical language tag, `und` when unknown */
	language: string;
	forced: boolean;
	hearingImpaired: boolean;
	commentary: boolean;
	title?: string;
}

export interface EmbeddedReference {
	track: EmbeddedSubtitleTrack;
	spans: TimeSpan[];
}

/** The subtitle tracks of a probe that are usable as a timing reference. */
export function listEmbeddedSubtitleTracks(probe: FFprobeOutput): EmbeddedSubtitleTrack[] {
	return getSubtitleStreams(probe).flatMap((stream) => {
		const track = toTrack(stream);
		return track ? [track] : [];
	});
}

function toTrack(stream: FFprobeStream): EmbeddedSubtitleTrack | null {
	const codec = stream.codec_name ?? '';
	const kind = TEXT_CODECS.has(codec) ? 'text' : IMAGE_CODECS.has(codec) ? 'image' : null;
	if (!kind) return null;
	const title = stream.tags?.title;
	return {
		index: stream.index,
		codec,
		kind,
		language: normalizeLanguageTag(stream.tags?.language),
		...classifySubtitleTrack({
			title,
			forced: stream.disposition?.forced === 1,
			hearingImpaired: stream.disposition?.hearing_impaired === 1,
			commentary: stream.disposition?.comment === 1
		}),
		title
	};
}

/**
 * Reference candidates, best first: full (not forced, not commentary) tracks,
 * the subtitle's own language before the others (closest cue splitting), and
 * plain before hearing-impaired tracks (no sound-effect cues).
 */
export function rankReferenceTracks(
	tracks: EmbeddedSubtitleTrack[],
	language?: string | null
): EmbeddedSubtitleTrack[] {
	const wanted = language ? normalizeLanguageTag(language) : 'und';
	const rank = (t: EmbeddedSubtitleTrack) =>
		(wanted !== 'und' && t.language === wanted ? 0 : 2) + (t.hearingImpaired ? 1 : 0);
	return tracks
		.filter((t) => !t.forced && !t.commentary)
		.sort((a, b) => rank(a) - rank(b) || a.index - b.index);
}

interface ImagePacket {
	start: number;
	/** 0 or NaN when the container stores none. */
	duration: number;
	size: number;
}

/** Cue spans from `ffprobe -show_entries packet=pts_time,duration_time,size -of csv=p=0`. */
export function parseImagePacketSpans(csv: string): TimeSpan[] {
	return imagePacketSpans(
		csv
			.split(/\r?\n/)
			.map((line) => line.split(','))
			.map(([pts, duration, size]) => ({
				start: Number(pts) * 1000,
				duration: Number(duration) * 1000,
				size: Number(size)
			}))
	);
}

/**
 * A packet carrying an image starts a cue; its duration ends it when the
 * container stores one, otherwise the next packet does (a PGS clear set or the
 * next image).
 */
function imagePacketSpans(all: ImagePacket[]): TimeSpan[] {
	const packets = all
		.filter((p) => Number.isFinite(p.start) && p.start >= 0 && Number.isFinite(p.size))
		.sort((a, b) => a.start - b.start);

	const spans: TimeSpan[] = [];
	packets.forEach((packet, i) => {
		if (packet.size <= CLEAR_PACKET_MAX_BYTES) return;
		const next = packets[i + 1];
		const end =
			Number.isFinite(packet.duration) && packet.duration > 0
				? packet.start + packet.duration
				: next
					? Math.min(next.start, packet.start + MAX_IMAGE_CUE_MS)
					: packet.start + LAST_IMAGE_CUE_MS;
		if (end > packet.start) {
			spans.push(createTimeSpan(Math.round(packet.start), Math.round(end)));
		}
	});
	return spans;
}

/**
 * Through the index of an MKV when it has one, otherwise by reading the whole
 * file. Waits its turn among the other reads of videos.
 */
function extractTrackSpans(videoPath: string, track: EmbeddedSubtitleTrack): Promise<TimeSpan[]> {
	return withVideoRead(async () => {
		const timeout = await videoReadTimeoutMs(videoPath, EXTRACTION_TIMEOUT_MS);
		return (
			(await readIndexedSpans(videoPath, track, timeout)) ??
			(await readTrackSpans(videoPath, track, { timeout, maxBuffer: EXTRACTION_MAX_BUFFER }))
		);
	});
}

/** Null when the video has no usable index for this track. */
async function readIndexedSpans(
	videoPath: string,
	track: EmbeddedSubtitleTrack,
	timeout: number
): Promise<TimeSpan[] | null> {
	const reader = await IndexedSubtitleReader.open(videoPath, track.index);
	if (!reader) return null;
	try {
		const timings = await reader.readTimings(AbortSignal.timeout(timeout));
		if (!timings) return null;
		if (track.kind === 'image') {
			return imagePacketSpans(
				timings.map(({ startMs, endMs, bytes }) => ({
					start: startMs,
					duration: endMs - startMs,
					size: bytes ?? 0
				}))
			);
		}
		return timings
			.filter(({ startMs, endMs }) => endMs > startMs)
			.map(({ startMs, endMs }) => createTimeSpan(Math.round(startMs), Math.round(endMs)))
			.sort((a, b) => a.start - b.start);
	} finally {
		await reader.close();
	}
}

async function readTrackSpans(
	videoPath: string,
	track: EmbeddedSubtitleTrack,
	options: { timeout: number; maxBuffer: number }
): Promise<TimeSpan[]> {
	if (track.kind === 'text') {
		const ffmpegPath = process.env.FFMPEG_PATH || 'ffmpeg';
		const { stdout } = await execFileAsync(
			ffmpegPath,
			[
				'-v',
				'error',
				'-nostdin',
				'-i',
				videoPath,
				'-map',
				`0:${track.index}`,
				'-f',
				'srt',
				'pipe:1'
			],
			options
		);
		return parseSubtitleToSpans(stdout, 'srt');
	}
	const ffprobePath = process.env.FFPROBE_PATH || 'ffprobe';
	const { stdout } = await execFileAsync(
		ffprobePath,
		[
			'-v',
			'error',
			'-select_streams',
			String(track.index),
			'-show_entries',
			'packet=pts_time,duration_time,size',
			'-of',
			'csv=p=0',
			videoPath
		],
		options
	);
	return parseImagePacketSpans(stdout);
}

/**
 * The best embedded subtitle track of a video as reference spans, or null
 * when it has none worth using (no track, only forced ones, too few cues,
 * a stream URL). Never throws: the caller falls back to the audio.
 */
export async function findEmbeddedReference(
	videoPath: string,
	opts: { language?: string | null; subtitleCueCount: number }
): Promise<EmbeddedReference | null> {
	// A .strm points at a remote stream: reading it whole is out of the question.
	if (extname(videoPath).toLowerCase() === '.strm') return null;

	try {
		const probe = await runFFprobe(videoPath);
		if (!probe) return null;
		const candidates = rankReferenceTracks(listEmbeddedSubtitleTracks(probe), opts.language);
		const minCues = Math.max(
			MIN_REFERENCE_CUES,
			Math.ceil(opts.subtitleCueCount * MIN_REFERENCE_CUE_SHARE)
		);

		for (const track of candidates.slice(0, MAX_TRACK_ATTEMPTS)) {
			const spans = await extractTrackSpans(videoPath, track);
			if (spans.length >= minCues) return { track, spans };
			logger.info(
				{ streamIndex: track.index, codec: track.codec, cues: spans.length, minCues },
				'Embedded subtitle track has too few cues to be a sync reference'
			);
		}
	} catch (error) {
		logger.warn(
			{ error: error instanceof Error ? error.message : String(error) },
			'Could not read embedded subtitle tracks; syncing against the audio'
		);
	}
	return null;
}
