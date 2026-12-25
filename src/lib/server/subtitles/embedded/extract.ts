/**
 * Write an embedded subtitle track out as subtitle file content.
 *
 * A track muxed into the video was timed against that exact video, so a
 * subtitle made from it needs no sync. Text tracks (SRT, ASS, WebVTT,
 * mov_text) are copied by ffmpeg; image tracks (Blu-ray PGS, DVD VobSub) are
 * decoded here and read with Tesseract.
 */

import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { promisify } from 'node:util';

import { createChildLogger } from '#lib/logging/index.js';
import { runFFprobe } from '#lib/server/library/ffprobe.js';
import type { SubtitleRequirement } from '#lib/shared/language-profile.js';
import { matchesRequirement } from '../requirement-matcher.js';
import { parseSubtitleToCues } from '../sync/parsers.js';
import { videoReadTimeoutMs, withVideoRead } from '../video-reads.js';
import { listEmbeddedSubtitleTracks, type EmbeddedSubtitleTrack } from '../sync/embedded-tracks.js';
import { bitmapToPgm, decodePgs, type PgsCue } from './pgs.js';
import { decodeVobsub, parseHexDump, parseIdxHeight, parseIdxPalette } from './vobsub.js';
import {
	cleanOcrText,
	getInstalledTesseractLanguages,
	ocrImages,
	tesseractLanguageFor
} from './ocr.js';

const logger = createChildLogger({ logDomain: 'subtitles' as const });
const execFileAsync = promisify(execFile);

const EXTRACTION_TIMEOUT_MS = 600_000;
const EXTRACTION_MAX_BUFFER = 64 * 1024 * 1024;
/** ffprobe hex-dumps every DVD subtitle packet: about 20 kB of JSON per cue. */
const VOBSUB_PROBE_MAX_BUFFER = 256 * 1024 * 1024;

/** Codecs ffmpeg can copy (ASS) or convert (the rest) to a text subtitle. */
const ASS_CODECS = new Set(['ass', 'ssa']);
/** Image codecs this module can read. DVB subtitles are not decoded. */
const OCR_CODECS = new Set(['hdmv_pgs_subtitle', 'dvd_subtitle']);

/** A full track has at least this many cues... */
const MIN_FULL_TRACK_CUES = 30;
/** ...and this many per minute of video: a forced track has a handful per film. */
const MIN_FULL_TRACK_CUES_PER_MINUTE = 1.5;
/** OCR that reads text from fewer cues than this share has failed. */
const MIN_OCR_TEXT_SHARE = 0.8;
/** Each extraction reads the whole file: try at most this many tracks. */
const MAX_TRACK_ATTEMPTS = 2;

export interface EmbeddedExtractOptions {
	/** Copy text tracks (SRT, ASS, WebVTT) */
	allowText: boolean;
	/** Read image tracks (PGS, VobSub) with OCR */
	allowImage: boolean;
}

export interface EmbeddedExtraction {
	content: Buffer;
	format: 'srt' | 'ass';
	track: EmbeddedSubtitleTrack;
	method: 'copy' | 'ocr';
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
		.filter((t) =>
			t.kind === 'text' ? opts.allowText : opts.allowImage && OCR_CODECS.has(t.codec)
		)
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
	if (!opts.allowText && !opts.allowImage) return null;

	try {
		const probe = await runFFprobe(videoPath);
		if (!probe) return null;
		const duration = Number(probe.format?.duration);
		const durationSeconds = Number.isFinite(duration) && duration > 0 ? duration : null;
		const candidates = candidateTracks(listEmbeddedSubtitleTracks(probe), requirement, opts);

		for (const track of candidates.slice(0, MAX_TRACK_ATTEMPTS)) {
			const extraction =
				track.kind === 'text'
					? await extractTextTrack(videoPath, track)
					: await extractImageTrack(videoPath, track);
			if (!extraction) continue;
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

/** An ffmpeg run over the whole of `videoPath`, in turn with the other whole-video reads. */
function runFfmpeg(videoPath: string, args: string[]): Promise<Buffer> {
	const ffmpegPath = process.env.FFMPEG_PATH || 'ffmpeg';
	return withVideoRead(async () => {
		const { stdout } = await execFileAsync(
			ffmpegPath,
			['-v', 'error', '-nostdin', '-i', videoPath, ...args],
			{
				timeout: await videoReadTimeoutMs(videoPath, EXTRACTION_TIMEOUT_MS),
				maxBuffer: EXTRACTION_MAX_BUFFER,
				encoding: 'buffer'
			}
		);
		return stdout;
	});
}

async function extractTextTrack(
	videoPath: string,
	track: EmbeddedSubtitleTrack
): Promise<EmbeddedExtraction | null> {
	const format = ASS_CODECS.has(track.codec) ? 'ass' : 'srt';
	const content = await runFfmpeg(videoPath, [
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

async function extractImageTrack(
	videoPath: string,
	track: EmbeddedSubtitleTrack
): Promise<EmbeddedExtraction | null> {
	const ocrLanguage = tesseractLanguageFor(track.language);
	if (!ocrLanguage || !(await getInstalledTesseractLanguages()).has(ocrLanguage)) {
		logger.info(
			{ streamIndex: track.index, language: track.language, ocrLanguage },
			'No Tesseract model for this subtitle language; skipping the image track'
		);
		return null;
	}

	const workDir = await mkdtemp(join(tmpdir(), 'cinephage-ocr-'));
	try {
		const cues =
			track.codec === 'dvd_subtitle'
				? await readVobsubCues(videoPath, track)
				: await readPgsCues(videoPath, track, workDir);
		if (cues.length === 0) return null;

		// One image at a time: a film has a thousand cues, each a few hundred kB as PGM.
		const imagePaths: string[] = [];
		for (const [i, cue] of cues.entries()) {
			const path = join(workDir, `${i}.pgm`);
			// DVD-resolution glyphs are too small for Tesseract: double them.
			const scale = cue.frameHeight > 0 && cue.frameHeight < 720 ? 2 : 1;
			await writeFile(path, bitmapToPgm(cue.bitmap, { scale }));
			imagePaths.push(path);
		}
		const started = performance.now();
		const texts = await ocrImages(workDir, imagePaths, ocrLanguage, (p, c) => writeFile(p, c));
		const lines = texts.map((text) => cleanOcrText(text, track.language));
		const read = lines.filter(Boolean).length;
		logger.info(
			{
				streamIndex: track.index,
				cues: cues.length,
				read,
				ocrMs: Math.round(performance.now() - started)
			},
			'Read an embedded image subtitle track with OCR'
		);
		if (read < cues.length * MIN_OCR_TEXT_SHARE) {
			logger.warn(
				{ streamIndex: track.index, cues: cues.length, read },
				'OCR read too few cues of the embedded image track'
			);
			return null;
		}
		const content = Buffer.from(buildSrt(cues, lines), 'utf8');
		return { content, format: 'srt', track, method: 'ocr', cueCount: read };
	} finally {
		await rm(workDir, { recursive: true, force: true });
	}
}

/** A PGS track copied out as a .sup stream: ffmpeg reads the whole video for it. */
async function readPgsCues(
	videoPath: string,
	track: EmbeddedSubtitleTrack,
	workDir: string
): Promise<PgsCue[]> {
	const supPath = join(workDir, 'track.sup');
	await runFfmpeg(videoPath, ['-map', `0:${track.index}`, '-c:s', 'copy', '-f', 'sup', supPath]);
	return decodePgs(await readFile(supPath));
}

/** A DVD track's packets and idx header, as ffprobe hex dumps. */
async function readVobsubCues(videoPath: string, track: EmbeddedSubtitleTrack): Promise<PgsCue[]> {
	const ffprobePath = process.env.FFPROBE_PATH || 'ffprobe';
	const probe = (entries: string[], timeout: number) =>
		execFileAsync(
			ffprobePath,
			['-v', 'error', '-select_streams', String(track.index), ...entries, '-of', 'json', videoPath],
			{ timeout, maxBuffer: VOBSUB_PROBE_MAX_BUFFER }
		).then(({ stdout }) => JSON.parse(stdout) as Record<string, unknown>);

	// The stream header is read from the start of the file; the packets need all of it.
	const streams = (await probe(['-show_streams', '-show_data'], EXTRACTION_TIMEOUT_MS)).streams as
		Array<{ extradata?: string }> | undefined;
	const idx = Buffer.from(parseHexDump(streams?.[0]?.extradata ?? '')).toString('latin1');
	const packetProbe = await withVideoRead(async () =>
		probe(
			['-show_packets', '-show_data'],
			await videoReadTimeoutMs(videoPath, EXTRACTION_TIMEOUT_MS)
		)
	);
	const packets = (packetProbe.packets ?? []) as Array<{
		pts_time?: string;
		duration_time?: string;
		data?: string;
	}>;
	return decodeVobsub(
		packets.flatMap((p) => {
			const pts = Number(p.pts_time);
			if (!Number.isFinite(pts) || !p.data) return [];
			const duration = Number(p.duration_time);
			return [
				{
					ptsMs: pts * 1000,
					durationMs: Number.isFinite(duration) && duration > 0 ? duration * 1000 : null,
					data: parseHexDump(p.data)
				}
			];
		}),
		parseIdxPalette(idx),
		parseIdxHeight(idx)
	);
}

function formatSrtTime(ms: number): string {
	const h = Math.floor(ms / 3_600_000);
	const m = Math.floor((ms % 3_600_000) / 60_000);
	const s = Math.floor((ms % 60_000) / 1000);
	const pad = (n: number, w = 2) => String(n).padStart(w, '0');
	return `${pad(h)}:${pad(m)}:${pad(s)},${pad(ms % 1000, 3)}`;
}

/** SRT from timed cues and their text; a cue shown in the top half keeps its place with {\an8}. */
export function buildSrt(cues: PgsCue[], texts: string[]): string {
	const blocks: string[] = [];
	cues.forEach((cue, i) => {
		const text = texts[i];
		if (!text) return;
		const top = cue.frameHeight > 0 && cue.y + cue.bitmap.height < cue.frameHeight / 2;
		blocks.push(
			`${blocks.length + 1}\n${formatSrtTime(cue.startMs)} --> ${formatSrtTime(cue.endMs)}\n${
				top ? '{\\an8}' : ''
			}${text}\n`
		);
	});
	return blocks.join('\n');
}
