/**
 * Where a copied H.264 stream can start for a browser.
 *
 * Containers flag every I-frame as a keyframe, but in many Blu-ray remuxes only
 * some are IDR frames. Chromium's Media Source looks at the frame itself and
 * drops everything before the first IDR: playback starts seconds late, or never
 * when none follows. The start of a file is always one.
 */

import { spawn } from 'node:child_process';
import { getFfmpegPath } from './ffmpeg.js';

const PROBE_TIMEOUT_MS = 5000;
/** Starting further back than this would replay too much. */
const LOOKBACK_SEC = 12;
/** ffmpeg stores Matroska times in milliseconds; both sides round. */
const EPSILON_SEC = 0.002;

/** Presentation times, in seconds, of the packets in a `framecrc` listing. */
export function parseFrameTimes(listing: string): number[] {
	const base = /^#tb 0: (\d+)\/(\d+)/m.exec(listing);
	if (!base) return [];
	const unit = Number(base[1]) / Number(base[2]);
	return listing
		.split('\n')
		.filter((line) => line !== '' && !line.startsWith('#'))
		.map((line) => Number(line.split(',')[2]) * unit)
		.filter((time) => Number.isFinite(time));
}

/** IDR frames between two positions; null when they could not be read. */
function idrTimes(sourcePath: string, fromSec: number, toSec: number): Promise<number[] | null> {
	return new Promise((resolve) => {
		let stdout = '';
		const args = ['-nostdin', '-v', 'error', '-ss', fromSec.toFixed(3)];
		args.push('-t', (toSec - fromSec).toFixed(3), '-copyts', '-i', sourcePath);
		args.push('-map', '0:v:0', '-c', 'copy');
		// Drop everything but IDR slices, then list what is left.
		args.push('-bsf:v', 'h264_mp4toannexb,filter_units=pass_types=5', '-f', 'framecrc', '-');
		const proc = spawn(getFfmpegPath(), args, {
			stdio: ['ignore', 'pipe', 'ignore'],
			timeout: PROBE_TIMEOUT_MS,
			killSignal: 'SIGKILL'
		});
		proc.stdout.on('data', (chunk: Buffer) => {
			stdout += chunk.toString();
		});
		proc.on('error', () => resolve(null));
		proc.on('close', (code) => resolve(code === 0 ? parseFrameTimes(stdout) : null));
	});
}

/**
 * The keyframe to start at instead of `keyframeSec`: itself when it is an IDR
 * frame, else the last one shortly before. `none` means the video has to be
 * re-encoded to start here. When it cannot be told, nothing changes.
 */
export async function h264RestartPoint(
	sourcePath: string,
	keyframeSec: number
): Promise<number | 'none'> {
	if (!(keyframeSec > 0)) return 0;
	// Most files only have IDR keyframes: look at this one first.
	const here = await idrTimes(sourcePath, keyframeSec, keyframeSec + 0.2);
	if (here === null) return keyframeSec;
	if (here.some((time) => Math.abs(time - keyframeSec) <= EPSILON_SEC)) return keyframeSec;

	const from = Math.max(0, keyframeSec - LOOKBACK_SEC);
	const before = await idrTimes(sourcePath, from, keyframeSec);
	if (before === null) return keyframeSec;
	return before.findLast((time) => time <= keyframeSec + EPSILON_SEC) ?? 'none';
}
