/**
 * Build the VOD HLS playlist for one playback session.
 *
 * Combines the pure segment math (`vod-playlist.ts`) with the metadata sources
 * (`mkv-cues.ts`, `video-stats.ts`, `keyframes.ts`) and caches the expensive
 * per-file reads for the process lifetime. `createSession` calls this before
 * spawning ffmpeg: a non-null result means the playlist's segment count is
 * known to match what ffmpeg will write.
 */

import { stat } from 'node:fs/promises';
import { findKeyframeAtOrBefore, listKeyframes } from './keyframes.js';
import { readMkvCueData, type MkvCueData } from './mkv-cues.js';
import { resolveVideoStats } from './video-stats.js';
import {
	frameAlignedSegmentDurations,
	keyframeSegmentDurations,
	renderVodPlaylist
} from './vod-playlist.js';

export interface SessionVodPlaylistInput {
	sourcePath: string;
	method: 'remux' | 'transcode';
	startPositionSec: number;
	durationSec: number;
	fps?: number | null;
	/** Segment length to cut at, the same as ffmpeg's `-hls_time`. */
	segmentDurationSec: number;
}

export interface SessionVodPlaylist {
	durationsSec: number[];
	playlist: string;
	/** Exact r_frame_rate used for the transcode frame math (null for remux). */
	exactFps: number | null;
}

const CACHE_LIMIT = 100;
const cueCache = new Map<string, MkvCueData>();
const scanCache = new Map<string, number[]>();

function remember<T>(cache: Map<string, T>, key: string, value: T): void {
	if (cache.size >= CACHE_LIMIT) {
		const oldest = cache.keys().next().value;
		if (oldest !== undefined) cache.delete(oldest);
	}
	cache.set(key, value);
}

/** Drop cached cues/keyframe scans (tests). */
export function clearSessionPlaylistCaches(): void {
	cueCache.clear();
	scanCache.clear();
}

async function fileKey(sourcePath: string): Promise<string> {
	try {
		const info = await stat(sourcePath);
		return `${sourcePath}|${info.size}|${Math.trunc(info.mtimeMs)}`;
	} catch {
		return sourcePath;
	}
}

async function cachedCues(sourcePath: string): Promise<MkvCueData | null> {
	const key = await fileKey(sourcePath);
	if (cueCache.has(key)) return cueCache.get(key) ?? null;
	const data = await readMkvCueData(sourcePath);
	if (data) remember(cueCache, key, data);
	return data;
}

async function cachedKeyframeScan(sourcePath: string): Promise<number[] | null> {
	const key = await fileKey(sourcePath);
	if (scanCache.has(key)) return scanCache.get(key) ?? null;
	const data = await listKeyframes(sourcePath);
	// A failed scan is mostly a busy disk: the next start must be able to retry.
	if (data) remember(scanCache, key, data);
	return data;
}

/** A longer gap before the target means the index is incomplete there. */
const MAX_INDEX_GAP_SEC = 60;

/**
 * Keyframe a remux starts at for `targetSec`. The file's index already lists
 * them and is needed for the playlist anyway; without one, ffprobe reads the
 * film around that position, which takes seconds on a large file and fails when
 * the disk is busy.
 */
export async function remuxStartKeyframe(
	sourcePath: string,
	targetSec: number
): Promise<number | null> {
	if (!(targetSec > 0)) return 0;
	const cues = await cachedCues(sourcePath);
	const indexed = cues?.keyframesSec.findLast((time) => time <= targetSec);
	if (indexed !== undefined && targetSec - indexed <= MAX_INDEX_GAP_SEC) return indexed;
	return findKeyframeAtOrBefore(sourcePath, targetSec);
}

export async function buildSessionVodPlaylist(
	input: SessionVodPlaylistInput
): Promise<SessionVodPlaylist | null> {
	const segmentSec = input.segmentDurationSec;
	const start = Math.max(0, input.startPositionSec);

	if (input.method === 'transcode') {
		const stats = await resolveVideoStats(input.sourcePath);
		const exactFps = stats?.fps ?? (input.fps && input.fps > 0 ? input.fps : 24) ?? 24;
		const gop = Math.max(1, Math.round(exactFps * segmentSec));
		const startFrames = Math.round(start * exactFps);
		let remainingFrames: number;
		if (stats && stats.frameCount > 0) {
			remainingFrames = Math.max(0, stats.frameCount - startFrames);
		} else {
			const duration = input.durationSec > 0 ? input.durationSec : (stats?.durationSec ?? 0);
			remainingFrames = Math.max(1, Math.round(Math.max(0, duration - start) * exactFps));
		}
		const durations = frameAlignedSegmentDurations(remainingFrames, gop, exactFps);
		const playlist = renderVodPlaylist(durations);
		if (!playlist) return null;
		return { durationsSec: durations, playlist, exactFps };
	}

	// Remux: keyframes define the segment boundaries.
	const cues = await cachedCues(input.sourcePath);
	const totalDuration =
		cues && cues.durationSec > 0
			? cues.durationSec
			: input.durationSec > 0
				? input.durationSec
				: (cues?.durationSec ?? 0);
	let durations: number[] | null = null;
	if (cues) {
		durations = keyframeSegmentDurations(cues.keyframesSec, totalDuration, start, segmentSec);
	}
	if (!durations) {
		const scanned = await cachedKeyframeScan(input.sourcePath);
		if (scanned) {
			durations = keyframeSegmentDurations(scanned, totalDuration, start, segmentSec);
		}
	}
	if (!durations) {
		// A remux copies the video bitstream, so ffmpeg cuts at source
		// keyframes. Without keyframe metadata a fabricated equal-segment
		// playlist would not match the segments ffmpeg writes: fail instead of
		// shipping a VOD playlist with an unknowable segment count (the caller
		// reports NO_MEDIA_INFO rather than desynchronising playback).
		return null;
	}
	const playlist = renderVodPlaylist(durations);
	if (!playlist) return null;
	return { durationsSec: durations, playlist, exactFps: null };
}
