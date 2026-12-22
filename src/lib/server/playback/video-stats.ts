/**
 * Exact video frame rate + frame count for a source file.
 *
 * The transcode segment plan has to predict how many frames ffmpeg will emit
 * per HLS segment so the served VOD playlist's segment count matches the files
 * ffmpeg actually writes. The library's stored `fps` is a rounded float (and
 * containers can use odd rationals such as 13978/583), so ask ffprobe for the
 * exact `r_frame_rate` and frame count and cache the result per file.
 *
 * Fast path: MP4 exposes `nb_frames` in metadata and mkvmerge writes a
 * `NUMBER_OF_FRAMES` stream tag; both are read from headers in milliseconds.
 * Files without either (e.g. ffmpeg-remuxed MKV) are read near their end: the
 * last frame's time gives the count. Counting every packet of a multi-gigabyte
 * file can take longer than the timeout, so it only comes last.
 */

import { spawn } from 'node:child_process';
import { stat } from 'node:fs/promises';

export interface VideoStats {
	fps: number;
	frameCount: number;
	durationSec: number | null;
}

export const VIDEO_STATS_TIMEOUT_MS = 15_000;
const METADATA_TIMEOUT_MS = 5_000;
const CACHE_LIMIT = 100;
/** Read this much of the end: audio may go on after the last frame. */
const TAIL_SEC = 30;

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

function parseCount(raw: unknown): number | null {
	const value = Number(typeof raw === 'string' ? raw.replace(',', '') : raw);
	return Number.isFinite(value) && value > 0 ? Math.trunc(value) : null;
}

function parseDuration(parsed: { format?: { duration?: string } }): number | null {
	if (parsed.format?.duration === undefined) return null;
	const duration = Number(parsed.format.duration);
	return Number.isFinite(duration) && duration > 0 ? duration : null;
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
		const frameCount = parseCount(stream.nb_read_packets);
		const durationSec = parseDuration(parsed);
		if (fps === null || frameCount === null) return null;
		return { fps, frameCount, durationSec };
	} catch {
		return null;
	}
}

/** Parse the metadata-only probe (no packet scan). */
export function parseVideoMetadataJson(stdout: string): VideoStats | null {
	try {
		const parsed = JSON.parse(stdout) as {
			streams?: Array<Record<string, unknown>>;
			format?: { duration?: string };
		};
		const stream = parsed.streams?.[0];
		if (!stream) return null;
		const fps = parseFrameRate(stream.r_frame_rate);
		if (fps === null) return null;
		const tags =
			stream.tags && typeof stream.tags === 'object'
				? (stream.tags as Record<string, unknown>)
				: {};
		// Older mkvmerge versions add the language: NUMBER_OF_FRAMES-eng.
		const tagFrames = Object.entries(tags).find(([name]) =>
			/^number_?of_?frames(-\w+)?$/i.test(name)
		)?.[1];
		const frameCount = parseCount(stream.nb_frames) ?? parseCount(tagFrames);
		const durationSec = parseDuration(parsed);
		if (frameCount === null) return null;
		return { fps, frameCount, durationSec };
	} catch {
		return null;
	}
}

function runFfprobe(args: string[], timeoutMs: number): Promise<string | null> {
	return new Promise((resolve) => {
		let stdout = '';
		let settled = false;
		const finish = (value: string | null) => {
			if (settled) return;
			settled = true;
			if (timer) clearTimeout(timer);
			resolve(value);
		};
		let timer: NodeJS.Timeout | null = null;
		let proc: ReturnType<typeof spawn>;
		try {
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
			if (code !== 0) finish(null);
			else finish(stdout);
		});
	});
}

/** Frame count from the time of the last frame, for files that do not state it. */
export function frameCountFromTail(packetTimes: string, fps: number): number | null {
	let last = -1;
	for (const line of packetTimes.split('\n')) {
		const time = Number.parseFloat(line);
		if (time > last) last = time;
	}
	return last < 0 ? null : Math.round(last * fps) + 1;
}

async function probeTail(sourcePath: string, metadata: string): Promise<VideoStats | null> {
	const parsed = JSON.parse(metadata) as {
		streams?: Array<Record<string, unknown>>;
		format?: { duration?: string };
	};
	const fps = parseFrameRate(parsed.streams?.[0]?.r_frame_rate);
	const durationSec = parseDuration(parsed);
	if (fps === null || durationSec === null) return null;
	const args = ['-v', 'error', '-select_streams', 'v:0', '-read_intervals'];
	args.push(`${Math.max(0, durationSec - TAIL_SEC).toFixed(3)}%`);
	args.push('-show_entries', 'packet=pts_time', '-of', 'csv=p=0', sourcePath);
	const times = await runFfprobe(args, METADATA_TIMEOUT_MS);
	const frameCount = times ? frameCountFromTail(times, fps) : null;
	return frameCount === null ? null : { fps, frameCount, durationSec };
}

async function probeVideoStats(sourcePath: string): Promise<VideoStats | null> {
	// Fast metadata-only pass: MP4 nb_frames / MKV NUMBER_OF_FRAMES tag.
	const metadataOut = await runFfprobe(
		[
			'-v',
			'error',
			'-select_streams',
			'v:0',
			'-show_entries',
			'stream=r_frame_rate,nb_frames:stream_tags:format=duration',
			'-of',
			'json',
			sourcePath
		],
		METADATA_TIMEOUT_MS
	);
	if (metadataOut) {
		const fast = parseVideoMetadataJson(metadataOut);
		if (fast) return fast;
		const tail = await probeTail(sourcePath, metadataOut);
		if (tail) return tail;
	}

	// Fallback: count packets (slower on cold large files, but exact).
	const countedOut = await runFfprobe(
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
		VIDEO_STATS_TIMEOUT_MS
	);
	return countedOut ? parseVideoStatsJson(countedOut) : null;
}

/**
 * Exact fps + frame count for `sourcePath`, cached by path + size + mtime.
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
