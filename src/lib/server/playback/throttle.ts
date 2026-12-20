/**
 * Encode-ahead throttling and segment pruning helpers (pure).
 *
 * The transcoder runs as a single ffmpeg process writing fMP4 HLS segments in
 * order. Jellyfin pauses the encoder when it gets far ahead of the player;
 * here the manager SIGSTOP/SIGCONTs ffmpeg based on how many segments exist
 * beyond the last segment the client requested, and prunes segments behind the
 * play head. All arithmetic lives here so it can be tested without a process.
 */

export const SEGMENT_BACKLOG = 15;

export type ThrottleAction = 'run' | 'pause';

function clampInt(value: number): number {
	return Number.isFinite(value) ? Math.trunc(value) : 0;
}

/** Number of segments the encoder may run ahead for a seconds budget. */
export function maxAheadSegments(maxEncodeAheadSec: number, segmentDurationSec: number): number {
	const ahead = clampInt(maxEncodeAheadSec);
	if (ahead <= 0) return 0;
	const seg = Math.max(1, clampInt(segmentDurationSec));
	return Math.max(1, Math.ceil(ahead / seg));
}

/**
 * Compare the number of segments already in the playlist with the segment the
 * client last requested (0-based). `producedSegments` counts only closed
 * segments listed by ffmpeg. With no request yet the first segment is assumed.
 */
export function throttleAction(input: {
	producedSegments: number;
	lastRequestedSegment: number;
	maxAheadSegments: number;
}): ThrottleAction {
	if (input.maxAheadSegments <= 0) return 'run';
	const reference = Math.max(0, clampInt(input.lastRequestedSegment));
	const ahead = clampInt(input.producedSegments) - (reference + 1);
	return ahead >= input.maxAheadSegments ? 'pause' : 'run';
}

/** Count media segment lines in an ffmpeg HLS playlist. */
export function countPlaylistSegments(
	playlist: string,
	isSegment: (name: string) => boolean
): number {
	let count = 0;
	for (const raw of playlist.split('\n')) {
		if (isSegment(raw.trim())) count += 1;
	}
	return count;
}

/** Segment indexes that can be deleted once `lastRequestedSegment` is served. */
export function segmentsToPrune(
	lastRequestedSegment: number,
	pruneFloor: number,
	backlog = SEGMENT_BACKLOG
): number[] {
	const cutoff = clampInt(lastRequestedSegment) - Math.max(0, clampInt(backlog));
	const out: number[] = [];
	for (let index = Math.max(0, clampInt(pruneFloor)); index < cutoff; index += 1) {
		out.push(index);
	}
	return out;
}
