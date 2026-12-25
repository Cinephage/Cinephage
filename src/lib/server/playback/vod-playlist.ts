/**
 * VOD HLS playlist construction (pure).
 *
 * Jellyfin serves a VOD playlist whose segment count and EXTINF durations are
 * known before the encoder finishes: ffmpeg keeps encoding continuously, and
 * segment requests wait for the file just like before. The playlist source of
 * truth is computed here from one of:
 *  - transcodes: exact frame count ÷ GOP length (ffmpeg's keyframes are forced
 *    every `gop` frames, so segment lengths are `frames / fps` exactly);
 *  - remuxes: the source keyframe list with the same cut rule ffmpeg's HLS
 *    muxer uses (cut at the first keyframe at or past each desired cut time).
 *
 * Everything is computed in integer microseconds so EXTINF rounding cannot
 * accumulate over a feature-length file.
 */

export const TRANSCODE_SEGMENT_DURATION_SEC = 3;
export const REMUX_SEGMENT_DURATION_SEC = 6;

const MICROS = 1_000_000;

/**
 * Largest remux segment to aim for. A TV browser holds about 100 MB of video:
 * it refused the second 60 MB segment of a 90 Mbps film, downloaded it again
 * until enough had played, and stalled.
 */
const REMUX_SEGMENT_TARGET_BYTES = 24_000_000;
const REMUX_SEGMENT_MIN_SEC = 2;

/** `bitrate` is the source file's, in bits per second; a remux keeps it. */
export function segmentDurationSecFor(
	method: 'remux' | 'transcode',
	bitrate?: number | null
): number {
	if (method === 'transcode') return TRANSCODE_SEGMENT_DURATION_SEC;
	if (!bitrate || !(bitrate > 0)) return REMUX_SEGMENT_DURATION_SEC;
	const seconds = Math.floor((REMUX_SEGMENT_TARGET_BYTES * 8) / bitrate);
	return Math.min(REMUX_SEGMENT_DURATION_SEC, Math.max(REMUX_SEGMENT_MIN_SEC, seconds));
}

function toMicros(seconds: number): number {
	return Math.round(seconds * MICROS);
}

/**
 * Remaining frame count split into forced-GOP segments. `remainingFrames` and
 * `gopFrames` are whole frames; the returned durations sum to
 * `remainingFrames / fps`.
 */
export function frameAlignedSegmentDurations(
	remainingFrames: number,
	gopFrames: number,
	fps: number
): number[] {
	const frames = Math.trunc(remainingFrames);
	const gop = Math.max(1, Math.trunc(gopFrames));
	if (!Number.isFinite(fps) || fps <= 0 || frames <= 0) return [];
	const durations: number[] = [];
	let left = frames;
	while (left > 0) {
		const take = Math.min(gop, left);
		durations.push(take / fps);
		left -= take;
	}
	return durations;
}

/** Equal-length segments (fallback when no keyframe list is available). */
export function equalSegmentDurations(remainingSec: number, segmentSec: number): number[] {
	const total = toMicros(remainingSec);
	const seg = toMicros(segmentSec);
	if (!Number.isFinite(remainingSec) || remainingSec <= 0 || seg <= 0) return [];
	const count = Math.ceil(total / seg);
	const durations: number[] = [];
	for (let i = 0; i < count; i += 1) {
		const length = i === count - 1 ? total - seg * (count - 1) : seg;
		if (length > 0) durations.push(length / MICROS);
	}
	return durations;
}

/**
 * Keyframe-aligned segment durations matching ffmpeg's copy-mode HLS muxer.
 *
 * `keyframesSec` are absolute source keyframe times; the session starts at the
 * keyframe closest to `startPositionSec` (within 250 ms, since callers snap
 * that value to a keyframe). The cut rule, verified against ffmpeg's output:
 * maintain `desiredCut = n × desiredSegment`; cut at every keyframe
 * `>= desiredCut`, then advance `desiredCut` by one desired length (the grid
 * does not reset to the actual cut time, which is why ffmpeg produces short
 * segments right after a long one). A final segment covers the tail.
 */
export function keyframeSegmentDurations(
	keyframesSec: number[],
	totalDurationSec: number,
	startPositionSec: number,
	desiredSegmentSec: number
): number[] | null {
	if (!Array.isArray(keyframesSec) || keyframesSec.length === 0) return null;
	if (!(totalDurationSec > 0) || !(desiredSegmentSec > 0)) return null;
	const desiredUs = toMicros(desiredSegmentSec);
	if (desiredUs <= 0) return null;

	const startUs = toMicros(Math.max(0, startPositionSec));
	const totalUs = toMicros(totalDurationSec);
	const keyframeUs = keyframesSec
		.map((value) => toMicros(value))
		.filter((value) => Number.isFinite(value) && value >= 0)
		.sort((a, b) => a - b);
	if (keyframeUs.length === 0) return null;

	let firstIndex = -1;
	let bestDistance = Number.POSITIVE_INFINITY;
	for (let i = 0; i < keyframeUs.length; i += 1) {
		const distance = Math.abs(keyframeUs[i] - startUs);
		if (distance < bestDistance) {
			bestDistance = distance;
			firstIndex = i;
		}
	}
	if (firstIndex < 0 || bestDistance > 250_000) return null;
	const firstKeyframe = keyframeUs[firstIndex];
	const remainingTotal = totalUs - firstKeyframe;
	if (!(remainingTotal > 0)) return null;

	let desiredCut = desiredUs;
	let lastCut = 0;
	const lengths: number[] = [];
	for (let i = firstIndex; i < keyframeUs.length; i += 1) {
		const relative = keyframeUs[i] - firstKeyframe;
		if (relative >= desiredCut) {
			if (relative > lastCut) {
				lengths.push(relative - lastCut);
				lastCut = relative;
			}
			desiredCut += desiredUs;
		}
	}
	const tail = remainingTotal - lastCut;
	if (tail > 0) lengths.push(tail);
	return lengths.length > 0 ? lengths.map((us) => us / MICROS) : null;
}

function formatExtinf(durationSec: number): string {
	return `#EXTINF:${durationSec.toFixed(6)},`;
}

export interface VodsPlaylistNaming {
	/** Initialization segment URI (default `init.mp4`). */
	initName?: string;
	/** Segment filename prefix (default `seg_`). */
	segmentPrefix?: string;
}

/**
 * Render a complete VOD fMP4 HLS playlist for `seg_%05d.m4s` segments and
 * `init.mp4` (or a variant's naming). Returns null when there are no segments.
 */
export function renderVodPlaylist(
	durationsSec: number[],
	naming: VodsPlaylistNaming = {}
): string | null {
	const durations = durationsSec.filter((value) => Number.isFinite(value) && value > 0);
	if (durations.length === 0) return null;
	const target = Math.max(1, Math.ceil(Math.max(...durations) - 1e-9));
	const initName = naming.initName ?? 'init.mp4';
	const prefix = naming.segmentPrefix ?? 'seg_';
	const lines: string[] = [
		'#EXTM3U',
		'#EXT-X-PLAYLIST-TYPE:VOD',
		'#EXT-X-VERSION:7',
		`#EXT-X-TARGETDURATION:${target}`,
		'#EXT-X-MEDIA-SEQUENCE:0',
		`#EXT-X-MAP:URI="${initName}"`
	];
	for (let index = 0; index < durations.length; index += 1) {
		lines.push(formatExtinf(durations[index]));
		lines.push(`${prefix}${String(index).padStart(5, '0')}.m4s`);
	}
	lines.push('#EXT-X-ENDLIST');
	return `${lines.join('\n')}\n`;
}

export interface MasterPlaylistVariant {
	/** Playlist URI relative to the master playlist (e.g. `main.m3u8`). */
	uri: string;
	bandwidth: number;
	width?: number;
	height?: number;
}

/** Master playlist listing the ladder's media playlists (highest first). */
export function renderMasterPlaylist(variants: MasterPlaylistVariant[]): string | null {
	if (variants.length === 0) return null;
	const lines: string[] = ['#EXTM3U', '#EXT-X-VERSION:7', '#EXT-X-INDEPENDENT-SEGMENTS'];
	for (const variant of variants) {
		const attrs = [`BANDWIDTH=${Math.max(1, Math.round(variant.bandwidth))}`];
		if (variant.width && variant.height) {
			attrs.push(`RESOLUTION=${Math.round(variant.width)}x${Math.round(variant.height)}`);
		}
		lines.push(`#EXT-X-STREAM-INF:${attrs.join(',')}`);
		lines.push(variant.uri);
	}
	return `${lines.join('\n')}\n`;
}
