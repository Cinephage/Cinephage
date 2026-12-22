/**
 * When an audio track really starts.
 *
 * Some dubs begin long after the picture (21 s on one Blu-ray remux). Copied as
 * is, such a track blocks playback: ffmpeg holds the fMP4 header and the first
 * segments back until it has seen an AC-3 packet, and a browser cannot play a
 * range where one of the two streams is missing. The container's own start time
 * does not tell, it reads 0.
 */

import { spawn } from 'node:child_process';

const PROBE_TIMEOUT_MS = 5000;
/** Later starts than this are not looked for. */
export const LATE_AUDIO_LIMIT_SEC = 120;
/** Players skip a shorter gap by themselves, so the original sound can stay. */
const TOLERANCE_SEC = 1.5;
const CACHE_LIMIT = 200;

const cache = new Map<string, number>();

/** Drop cached results (tests). */
export function clearAudioStartCache(): void {
	cache.clear();
}

function probeFirstPacket(sourcePath: string, streamIndex: number): Promise<number | null> {
	return new Promise((resolve) => {
		let stdout = '';
		const args = ['-v', 'error', '-select_streams', String(streamIndex)];
		// One packet, from the beginning: seeking on a track without an index
		// can read the whole file.
		args.push('-read_intervals', '%+#1', '-show_entries', 'packet=pts_time');
		args.push('-of', 'csv=p=0', sourcePath);
		const proc = spawn(process.env.FFPROBE_PATH || 'ffprobe', args, {
			stdio: ['ignore', 'pipe', 'ignore'],
			timeout: PROBE_TIMEOUT_MS,
			killSignal: 'SIGKILL'
		});
		proc.stdout.on('data', (chunk: Buffer) => {
			stdout += chunk.toString();
		});
		proc.on('error', () => resolve(null));
		proc.on('close', () => {
			const time = Number.parseFloat(stdout);
			resolve(Number.isFinite(time) ? time : null);
		});
	});
}

/**
 * Whether the track is still silent when playback starts at `startSec`. False
 * when it cannot be told: the track is then copied as usual.
 */
export async function audioStartsLate(
	sourcePath: string,
	fileSize: number,
	streamIndex: number,
	startSec: number
): Promise<boolean> {
	if (startSec >= LATE_AUDIO_LIMIT_SEC) return false;
	const key = `${sourcePath}|${fileSize}|${streamIndex}`;
	let first = cache.get(key);
	if (first === undefined) {
		const probed = await probeFirstPacket(sourcePath, streamIndex);
		if (probed === null) return false;
		if (cache.size >= CACHE_LIMIT) cache.clear();
		cache.set(key, probed);
		first = probed;
	}
	return first > startSec + TOLERANCE_SEC;
}
