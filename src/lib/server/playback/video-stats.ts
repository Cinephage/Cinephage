/**
 * Exact video frame rate + frame count for a source file.
 *
 * The transcode segment plan has to predict how many frames ffmpeg will emit
 * per HLS segment so the served VOD playlist's segment count matches the files
 * ffmpeg actually writes. The library's stored `fps` is a rounded float (and
 * containers can use odd rationals such as 13978/583), so ask ffprobe for the
 * exact `r_frame_rate` plus a packet count (`-count_packets` uses the container
 * index and measures ~0.5 s on a 2 GB MKV) and cache the result per file.
 */

import { spawn } from 'node:child_process';
import { stat } from 'node:fs/promises';

export interface VideoStats {
	fps: number;
	frameCount: number;
	durationSec: number | null;
}

export const VIDEO_STATS_TIMEOUT_MS = 15_000;
const CACHE_LIMIT = 100;

const cache = new Map<string, VideoStats | null>();

function ffprobePath(): string {
	return process.env.FFPROBE_PATH || 'ffprobe';
}

export function clearVideoStatsCache(): void {
	cache.clear();
}

/** `24000/1001` → 23.976…; plain decimals are accepted too. */
export function parseFrameRate(value: unknown): number | null {
	if (typeof value !== 'string' || value.trim() === '') return null;
	const text = value.trim();
	const slash = text.indexOf('/');
	let fps: number;
	if (slash >= 0) {
		const numerator = Number(text.slice(0, slash));
		const denominator = Number(text.slice(slash + 1));
		if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator <= 0) {
			return null;
		}
		fps = numerator / denominator;
	} else {
		fps = Number(text);
	}
	return Number.isFinite(fps) && fps > 0 ? fps : null;
}

export function parseVideoStatsJson(stdout: string): VideoStats | null {
	try {
		const parsed = JSON.parse(stdout) as {
			streams?: Array<Record<string, unknown>>;
			format?: { duration?: string };
		};
		const stream = parsed.streams?.[0];
		if (!stream) return null;
		const fps = parseFrameRate(stream.r_frame_rate);
		const packetsRaw = stream.nb_read_packets;
		const frameCount = Number(
			typeof packetsRaw === 'string' ? packetsRaw.replace(',', '') : packetsRaw
		);
		const duration = parsed.format?.duration !== undefined ? Number(parsed.format.duration) : NaN;
		if (fps === null || !Number.isFinite(frameCount) || frameCount <= 0) return null;
		return {
			fps,
			frameCount: Math.trunc(frameCount),
			durationSec: Number.isFinite(duration) && duration > 0 ? duration : null
		};
	} catch {
		return null;
	}
}

function probeVideoStats(sourcePath: string): Promise<VideoStats | null> {
	return new Promise((resolve) => {
		let stdout = '';
		let settled = false;
		const finish = (value: VideoStats | null) => {
			if (settled) return;
			settled = true;
			if (timer) clearTimeout(timer);
			resolve(value);
		};
		let timer: NodeJS.Timeout | null = null;
		let proc: ReturnType<typeof spawn>;
		try {
			proc = spawn(
				ffprobePath(),
				[
					'-v',
					'error',
					'-select_streams',
					'v:0',
					'-count_packets',
					'-show_entries',
					'stream=r_frame_rate,nb_read_packets:format=duration',
					'-of',
					'json',
					sourcePath
				],
				{ stdio: ['ignore', 'pipe', 'pipe'] }
			);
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
		}, VIDEO_STATS_TIMEOUT_MS);
		timer.unref();
		proc.stdout?.on('data', (chunk: Buffer) => {
			stdout += chunk.toString();
		});
		proc.on('error', () => finish(null));
		proc.on('close', (code) => {
			if (code !== 0) finish(null);
			else finish(parseVideoStatsJson(stdout));
		});
	});
}

/**
 * Exact fps + packet count for `sourcePath`, cached by path + size + mtime.
 * Returns null when ffprobe is unavailable or the file cannot be read.
 */
export async function resolveVideoStats(sourcePath: string): Promise<VideoStats | null> {
	let key = sourcePath;
	try {
		const info = await stat(sourcePath);
		key = `${sourcePath}|${info.size}|${Math.trunc(info.mtimeMs)}`;
	} catch {
		// stat failures fall through to the probe, which will fail too
	}
	if (cache.has(key)) return cache.get(key) ?? null;
	const probed = await probeVideoStats(sourcePath);
	if (cache.size >= CACHE_LIMIT) {
		const oldest = cache.keys().next().value;
		if (oldest !== undefined) cache.delete(oldest);
	}
	cache.set(key, probed);
	return probed;
}
