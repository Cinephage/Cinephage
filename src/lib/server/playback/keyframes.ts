/**
 * Video keyframe lookups for seek-by-restart.
 *
 * A remux copies the video bitstream, so ffmpeg can only start a session at a
 * keyframe at or before the requested position — not at the exact timestamp.
 * The client maps the session's local timeline onto file time with
 * `startPositionSec`, so that value has to be the keyframe the session really
 * starts at (otherwise timeline, overlays and subtitle sidecars drift by up to
 * one GOP). Transcodes are frame-accurate and do not use this module.
 */

import { spawn } from 'node:child_process';

export const KEYFRAME_PROBE_TIMEOUT_MS = 5000;
/** Full-file packet scan fallback (used only when container cues are absent). */
export const KEYFRAME_SCAN_TIMEOUT_MS = 20_000;
/** Look-back windows (seconds) tried in order before scanning from 0. */
const LOOKBACK_WINDOWS_SEC = [30, 180, 900];
/** Probe past the target so a keyframe exactly at the target is included. */
const END_CUSHION_SEC = 1;
const EPSILON = 1e-6;

/**
 * ffmpeg's copy seek (`-ss` before `-i` with `-c:v copy`) lands on the previous
 * keyframe when the seek time sits within ~2 frames of the target keyframe
 * (measured: keyframe 37.92 → `-ss 37.92`/`37.96`/`38.0` start at 32.92,
 * `-ss 38.05` starts at 37.92). Asking slightly past the keyframe keeps the
 * copy at that keyframe while `startPositionSec` stays the true content start.
 */
export const REMUX_SEEK_CUSHION_SEC = 0.2;

function ffprobePath(): string {
	return process.env.FFPROBE_PATH || 'ffprobe';
}

/**
 * Parse `-show_entries packet=pts_time,flags -of csv=p=0` lines into sorted
 * keyframe timestamps. Non-keyframe packets and unparsable timestamps are
 * skipped.
 */
export function parseKeyframePackets(stdout: string): number[] {
	const times: number[] = [];
	for (const raw of stdout.split('\n')) {
		const line = raw.trim();
		if (!line) continue;
		const [pts, flags] = line.split(',');
		if (!flags || !flags.includes('K')) continue;
		const time = Number(pts);
		if (Number.isFinite(time) && time >= 0) times.push(time);
	}
	return times.sort((a, b) => a - b);
}

function probeKeyframes(
	sourcePath: string,
	interval: string | null,
	timeoutMs: number
): Promise<number[] | null> {
	return new Promise((resolve) => {
		let stdout = '';
		let settled = false;
		const finish = (value: number[] | null) => {
			if (settled) return;
			settled = true;
			if (timer) clearTimeout(timer);
			resolve(value);
		};
		let timer: NodeJS.Timeout | null = null;
		let proc: ReturnType<typeof spawn>;
		try {
			const args = [
				'-v',
				'error',
				'-select_streams',
				'v:0',
				'-show_entries',
				'packet=pts_time,flags',
				'-of',
				'csv=p=0'
			];
			if (interval !== null) args.push('-read_intervals', interval);
			args.push(sourcePath);
			proc = spawn(ffprobePath(), args, { stdio: ['ignore', 'pipe', 'pipe'] });
		} catch {
			resolve(null);
			return;
		}
		timer = setTimeout(() => {
			try {
				proc.kill('SIGKILL');
			} catch {
				// already gone
			}
			finish(null);
		}, timeoutMs);
		timer.unref();
		proc.stdout?.on('data', (chunk: Buffer) => {
			stdout += chunk.toString();
		});
		proc.on('error', () => finish(null));
		proc.on('close', (code) => {
			if (code !== 0) {
				finish(null);
				return;
			}
			finish(parseKeyframePackets(stdout));
		});
	});
}

function probeKeyframesInWindow(
	sourcePath: string,
	startSec: number,
	endSec: number
): Promise<number[] | null> {
	return probeKeyframes(
		sourcePath,
		`${startSec.toFixed(3)}%${endSec.toFixed(3)}`,
		KEYFRAME_PROBE_TIMEOUT_MS
	);
}

/**
 * Every video keyframe timestamp in the file (ascending, seconds). Slow on
 * long files — only used when container metadata (MKV cues) is unavailable.
 */
export function listKeyframes(sourcePath: string): Promise<number[] | null> {
	return probeKeyframes(sourcePath, null, KEYFRAME_SCAN_TIMEOUT_MS);
}

/**
 * Last video keyframe at or before `targetSec`, in seconds of file time.
 * Returns `null` when no keyframe metadata could be read so the caller can
 * fall back to its previous behaviour instead of guessing.
 */
export async function findKeyframeAtOrBefore(
	sourcePath: string,
	targetSec: number
): Promise<number | null> {
	if (!(targetSec > 0)) return 0;
	const probeEnd = targetSec + END_CUSHION_SEC;
	for (const lookback of LOOKBACK_WINDOWS_SEC) {
		const start = Math.max(0, targetSec - lookback);
		const keyframes = await probeKeyframesInWindow(sourcePath, start, probeEnd);
		if (keyframes === null) return null;
		const before = keyframes.filter((time) => time <= targetSec + EPSILON);
		if (before.length > 0) return before[before.length - 1];
		if (start === 0) return null;
	}
	// The keyframe is older than the largest window (a long-GOP file).
	const keyframes = await probeKeyframesInWindow(sourcePath, 0, probeEnd);
	if (keyframes === null) return null;
	const before = keyframes.filter((time) => time <= targetSec + EPSILON);
	return before.length > 0 ? before[before.length - 1] : null;
}
