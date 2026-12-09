/**
 * Write an embedded subtitle track out as subtitle file content.
 *
 * A track muxed into the video was timed against that exact video, so a
 * subtitle made from it needs no sync. Text tracks (SRT, ASS, WebVTT,
 * mov_text) are copied or converted by ffmpeg.
 */

import { execFile } from 'node:child_process';
import { extname } from 'node:path';
import { promisify } from 'node:util';

import { createChildLogger } from '#lib/logging/index.js';
import { runFFprobe } from '#lib/server/library/ffprobe.js';
import type { SubtitleRequirement } from '#lib/shared/language-profile.js';
import { matchesRequirement } from '../requirement-matcher.js';
import { parseSubtitleToCues } from '../sync/parsers.js';
import { listEmbeddedSubtitleTracks, type EmbeddedSubtitleTrack } from '../sync/embedded-tracks.js';

const logger = createChildLogger({ logDomain: 'subtitles' as const });
const execFileAsync = promisify(execFile);

const EXTRACTION_TIMEOUT_MS = 600_000;
const EXTRACTION_MAX_BUFFER = 64 * 1024 * 1024;

/** Codecs ffmpeg can copy (ASS) or convert (the rest) to a text subtitle. */
const ASS_CODECS = new Set(['ass', 'ssa']);

/** A full track has at least this many cues... */
const MIN_FULL_TRACK_CUES = 30;
/** ...and this many per minute of video: a forced track has a handful per film. */
const MIN_FULL_TRACK_CUES_PER_MINUTE = 1.5;
/** Each extraction reads the whole file: try at most this many tracks. */
const MAX_TRACK_ATTEMPTS = 2;

export interface EmbeddedExtractOptions {
	/** Copy text tracks (SRT, ASS, WebVTT) */
	allowText: boolean;
	/** Read image tracks (PGS) with OCR */
	allowImage: boolean;
}

export interface EmbeddedExtraction {
	content: Buffer;
	format: 'srt' | 'ass';
	track: EmbeddedSubtitleTrack;
	method: 'copy';
	cueCount: number;
}

/**
 * Tracks that satisfy the requirement and that this module can extract,
 * best first: text before image (exact text, no OCR), the requirement's
 * hearing-impaired preference, then stream order.
 */
export function candidateTracks(
	tracks: EmbeddedSubtitleTrack[],
	requirement: SubtitleRequirement,
	opts: EmbeddedExtractOptions
): EmbeddedSubtitleTrack[] {
	const wantHi = requirement.accessibility === 'prefer-hi';
	const rank = (t: EmbeddedSubtitleTrack) =>
		(t.kind === 'text' ? 0 : 4) +
		(t.forced && requirement.variant === 'both' ? 2 : 0) +
		(t.hearingImpaired === wantHi ? 0 : 1);
	return tracks
		.filter((t) => !t.commentary)
		.filter((t) => t.kind === 'text' && opts.allowText)
		.filter((t) =>
			matchesRequirement(
				{ language: t.language, isForced: t.forced, isHearingImpaired: t.hearingImpaired },
				requirement
			)
		)
		.sort((a, b) => rank(a) - rank(b) || a.index - b.index);
}

/** Fewest cues a track needs to count as a full subtitle for a video of this length. */
export function minimumCues(forced: boolean, durationSeconds: number | null): number {
	if (forced) return 1;
	const perMinute = durationSeconds ? (durationSeconds / 60) * MIN_FULL_TRACK_CUES_PER_MINUTE : 0;
	return Math.max(MIN_FULL_TRACK_CUES, Math.ceil(perMinute));
}

/**
 * The first embedded track of the video that satisfies the requirement,
 * written out as subtitle content; null when there is none, it is too
 * short to be a full track, or reading it failed. Never throws.
 */
export async function extractEmbeddedSubtitle(
	videoPath: string,
	requirement: SubtitleRequirement,
	opts: EmbeddedExtractOptions
): Promise<EmbeddedExtraction | null> {
	// A .strm points at a remote stream: reading it whole is out of the question.
	if (extname(videoPath).toLowerCase() === '.strm') return null;
	if (!opts.allowText) return null;

	try {
		const probe = await runFFprobe(videoPath);
		if (!probe) return null;
		const duration = Number(probe.format?.duration);
		const durationSeconds = Number.isFinite(duration) && duration > 0 ? duration : null;
		const candidates = candidateTracks(listEmbeddedSubtitleTracks(probe), requirement, opts);

		for (const track of candidates.slice(0, MAX_TRACK_ATTEMPTS)) {
			const extraction = await extractTextTrack(videoPath, track);
			const minCues = minimumCues(track.forced, durationSeconds);
			if (extraction.cueCount >= minCues) return extraction;
			logger.info(
				{ streamIndex: track.index, codec: track.codec, cues: extraction.cueCount, minCues },
				'Embedded subtitle track has too few cues to be a full subtitle'
			);
		}
	} catch (error) {
		logger.warn(
			{ videoPath, error: error instanceof Error ? error.message : String(error) },
			'Could not extract an embedded subtitle track'
		);
	}
	return null;
}

async function runFfmpeg(args: string[]): Promise<Buffer> {
	const ffmpegPath = process.env.FFMPEG_PATH || 'ffmpeg';
	const { stdout } = await execFileAsync(ffmpegPath, ['-v', 'error', '-nostdin', ...args], {
		timeout: EXTRACTION_TIMEOUT_MS,
		maxBuffer: EXTRACTION_MAX_BUFFER,
		encoding: 'buffer'
	});
	return stdout;
}

async function extractTextTrack(
	videoPath: string,
	track: EmbeddedSubtitleTrack
): Promise<EmbeddedExtraction> {
	const format = ASS_CODECS.has(track.codec) ? 'ass' : 'srt';
	const content = await runFfmpeg([
		'-i',
		videoPath,
		'-map',
		`0:${track.index}`,
		'-c:s',
		format === 'ass' ? 'copy' : 'srt',
		'-f',
		format,
		'pipe:1'
	]);
	const cueCount = parseSubtitleToCues(content.toString('utf8'), format).length;
	return { content, format, track, method: 'copy', cueCount };
}
