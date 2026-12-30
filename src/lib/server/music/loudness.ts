/**
 * EBU R128 loudness analysis and ReplayGain 2.0 gains for the music library.
 *
 * One ffmpeg pass per file writes `integrated_lufs`, `true_peak_dbfs`,
 * `loudness_range_lu` and `analyzed_at` on `track_files`. Playback turns the
 * integrated value into a ReplayGain 2.0 gain against the -18 LUFS reference
 * (the same reference Plexamp and Symfonium default to), per track and per
 * album, so the player can level songs without a server-side transcode.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { and, eq, isNotNull, isNull, notLike, sql } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { albums, trackFiles, tracks } from '#lib/server/db/schema.js';
import { getFfmpegPath } from '#lib/server/playback/ffmpeg.js';
import { isPathInsideManagedRoot } from '#lib/server/filesystem/path-guard.js';
import { createChildLogger } from '#lib/logging/index.js';

const logger = createChildLogger({ module: 'MusicLoudness', logDomain: 'system' });

const execFileAsync = promisify(execFile);

/** ReplayGain 2.0 reference loudness in LUFS. */
export const REPLAYGAIN_REFERENCE_LUFS = -18;

const ANALYSIS_TIMEOUT_MS = 180_000;
const ANALYSIS_MAX_BUFFER = 16 * 1024 * 1024;

export interface LoudnessResult {
	integratedLufs: number | null;
	truePeakDbfs: number | null;
	loudnessRangeLu: number | null;
}

export interface TrackPlaybackFacts {
	codec: string | null;
	bitrateKbps: number | null;
	sampleRateHz: number | null;
	bitDepth: number | null;
	channels: number | null;
	durationSec: number | null;
	loudness: {
		integratedLufs: number | null;
		truePeakDbfs: number | null;
		loudnessRangeLu: number | null;
		trackGainDb: number | null;
		albumGainDb: number | null;
	} | null;
}

function parseNumber(raw: string | undefined): number | null {
	if (!raw) return null;
	const value = Number(raw);
	return Number.isFinite(value) ? value : null;
}

function lastMatch(output: string, pattern: RegExp): string | undefined {
	let match: RegExpExecArray | null;
	let last: RegExpExecArray | null = null;
	const expr = new RegExp(
		pattern.source,
		pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`
	);
	while ((match = expr.exec(output)) !== null) last = match;
	return last?.[1];
}

/**
 * Pull the summary block out of ffmpeg's `ebur128=peak=true` stderr.
 *
 * The filter prints a running meter for the whole file and one "Summary:"
 * block at the end; the summary wins when present, the last meter values are
 * the fallback for truncated logs.
 */
export function parseEbur128Summary(output: string): LoudnessResult {
	const summaryIndex = output.lastIndexOf('Summary:');
	const scope = summaryIndex >= 0 ? output.slice(summaryIndex) : output;
	const integrated = parseNumber(
		lastMatch(scope, /Integrated loudness:\s*\n\s*I:\s*(-?(?:\d+(?:\.\d+)?|inf|nan))\s*LUFS/i) ??
			lastMatch(scope, /\bI:\s*(-?(?:\d+(?:\.\d+)?|inf|nan))\s*LUFS/i)
	);
	const range = parseNumber(
		lastMatch(scope, /Loudness range:\s*\n\s*LRA:\s*(-?(?:\d+(?:\.\d+)?|inf|nan))\s*LU/i) ??
			lastMatch(scope, /\bLRA:\s*(-?(?:\d+(?:\.\d+)?|inf|nan))\s*LU/i)
	);
	const truePeak = parseNumber(
		lastMatch(scope, /True peak:\s*\n\s*Peak:\s*(-?(?:\d+(?:\.\d+)?|inf|nan))\s*dBFS/i) ??
			lastMatch(scope, /True peak:\s*Peak:\s*(-?(?:\d+(?:\.\d+)?|inf|nan))\s*dBFS/i) ??
			lastMatch(scope, /\bPeak:\s*(-?(?:\d+(?:\.\d+)?|inf|nan))\s*dBFS/i)
	);
	return { integratedLufs: integrated, truePeakDbfs: truePeak, loudnessRangeLu: range };
}

/** Gain in dB to bring `integratedLufs` to the -18 LUFS reference. */
export function replayGainDb(integratedLufs: number | null): number | null {
	if (integratedLufs === null || !Number.isFinite(integratedLufs)) return null;
	return Math.round((REPLAYGAIN_REFERENCE_LUFS - integratedLufs) * 10) / 10;
}

/** Energy-mean loudness of several track values (dB to linear power and back). */
export function meanLoudnessLufs(values: Array<number | null>): number | null {
	const finite = values.filter(
		(value): value is number => value !== null && Number.isFinite(value)
	);
	if (finite.length === 0) return null;
	const energy = finite.reduce((sum, value) => sum + 10 ** (value / 10), 0) / finite.length;
	return Math.round(10 * Math.log10(energy) * 10) / 10;
}

export async function analyzeFileLoudness(absolutePath: string): Promise<LoudnessResult> {
	const { stderr } = await execFileAsync(
		getFfmpegPath(),
		[
			'-hide_banner',
			'-nostats',
			'-i',
			absolutePath,
			'-filter_complex',
			'ebur128=peak=true',
			'-f',
			'null',
			'-'
		],
		{ timeout: ANALYSIS_TIMEOUT_MS, maxBuffer: ANALYSIS_MAX_BUFFER }
	);
	return parseEbur128Summary(stderr ?? '');
}

interface PendingRow {
	id: string;
	relativePath: string;
	albumPath: string | null;
}

function pendingFiles(limit: number): PendingRow[] {
	return db
		.select({
			id: trackFiles.id,
			relativePath: trackFiles.relativePath,
			albumPath: albums.path
		})
		.from(trackFiles)
		.innerJoin(albums, eq(trackFiles.albumId, albums.id))
		.where(and(isNull(trackFiles.analyzedAt), notLike(trackFiles.relativePath, '%.strm')))
		.orderBy(trackFiles.added)
		.limit(limit)
		.all();
}

export interface LoudnessAnalysisSummary {
	analyzed: number;
	failed: number;
	remaining: number;
}

/**
 * Analyse up to `limit` unanalysed local files. A file ffmpeg cannot read is
 * stamped `analyzed_at` too (with null values) so one corrupt file cannot keep
 * the task re-reading it on every run.
 */
export async function analyzePendingLoudness(
	options: {
		limit?: number;
		checkCancelled?: () => void;
	} = {}
): Promise<LoudnessAnalysisSummary> {
	const limit = Math.max(1, Math.min(options.limit ?? 500, 5000));
	const rows = pendingFiles(limit);
	let analyzed = 0;
	let failed = 0;

	for (const row of rows) {
		options.checkCancelled?.();
		const absolutePath = row.albumPath ? join(row.albumPath, row.relativePath) : row.relativePath;
		const now = Date.now();
		try {
			const stats = statSync(absolutePath);
			if (!stats.isFile() || !(await isPathInsideManagedRoot(absolutePath))) {
				throw new Error('file is missing or outside managed roots');
			}
			const result = await analyzeFileLoudness(absolutePath);
			db.update(trackFiles)
				.set({
					integratedLufs: result.integratedLufs,
					truePeakDbfs: result.truePeakDbfs,
					loudnessRangeLu: result.loudnessRangeLu,
					analyzedAt: now
				})
				.where(eq(trackFiles.id, row.id))
				.run();
			if (result.integratedLufs === null) failed += 1;
			else analyzed += 1;
		} catch (error) {
			failed += 1;
			logger.warn(
				{
					fileId: row.id,
					relativePath: row.relativePath,
					err: error instanceof Error ? error.message : String(error)
				},
				'[MusicLoudness] Analysis failed'
			);
			db.update(trackFiles).set({ analyzedAt: now }).where(eq(trackFiles.id, row.id)).run();
		}
	}

	const remainingRow = db
		.select({ value: sql<number>`count(*)` })
		.from(trackFiles)
		.where(and(isNull(trackFiles.analyzedAt), notLike(trackFiles.relativePath, '%.strm')))
		.get();
	return { analyzed, failed, remaining: Number(remainingRow?.value ?? 0) };
}

/**
 * Audio facts plus the loudness block for the stream decision response.
 *
 * The album gain uses every analysed file of the album (energy-mean loudness,
 * then one gain), so tracks from the same album level against each other.
 */
export function getTrackPlaybackFacts(trackId: string): TrackPlaybackFacts | null {
	const track = db
		.select({ id: tracks.id, albumId: tracks.albumId, duration: tracks.duration })
		.from(tracks)
		.where(eq(tracks.id, trackId))
		.get();
	if (!track) return null;

	const file = db
		.select({
			format: trackFiles.format,
			bitrateKbps: trackFiles.bitrateKbps,
			sampleRateHz: trackFiles.sampleRateHz,
			bitDepth: trackFiles.bitDepth,
			channels: trackFiles.channels,
			duration: trackFiles.duration,
			integratedLufs: trackFiles.integratedLufs,
			truePeakDbfs: trackFiles.truePeakDbfs,
			loudnessRangeLu: trackFiles.loudnessRangeLu
		})
		.from(trackFiles)
		.where(and(eq(trackFiles.trackId, trackId), notLike(trackFiles.relativePath, '%.strm')))
		.limit(1)
		.get();

	const albumValues = db
		.select({ integratedLufs: trackFiles.integratedLufs })
		.from(trackFiles)
		.innerJoin(tracks, eq(trackFiles.trackId, tracks.id))
		.where(and(eq(tracks.albumId, track.albumId), isNotNull(trackFiles.integratedLufs)))
		.all()
		.map((row) => row.integratedLufs);

	const integratedLufs = file?.integratedLufs ?? null;
	const albumLufs = meanLoudnessLufs(albumValues);

	return {
		codec: file?.format ?? null,
		bitrateKbps: file?.bitrateKbps ?? null,
		sampleRateHz: file?.sampleRateHz ?? null,
		bitDepth: file?.bitDepth ?? null,
		channels: file?.channels ?? null,
		durationSec: file?.duration ?? track.duration ?? null,
		loudness: {
			integratedLufs,
			truePeakDbfs: file?.truePeakDbfs ?? null,
			loudnessRangeLu: file?.loudnessRangeLu ?? null,
			trackGainDb: replayGainDb(integratedLufs),
			albumGainDb: replayGainDb(albumLufs)
		}
	};
}
