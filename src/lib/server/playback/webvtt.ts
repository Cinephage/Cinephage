/**
 * WebVTT timeline rebasing for subtitle sidecars.
 *
 * A subtitle sidecar is extracted from file time 0, but an HLS session that
 * started mid-file has its media timeline rebased to 0. Shifting the cue
 * timestamps by the session's start offset is what keeps subtitles on the right
 * frame after every seek (ffmpeg's own `-ss` handling of subtitle streams is
 * inconsistent across containers and seek paths, so the shift is done here).
 */

const TIMING_LINE =
	/^((?:\d{2,}:)?\d{2}:\d{2}\.\d{3})\s+-->\s+((?:\d{2,}:)?\d{2}:\d{2}\.\d{3})(.*)$/;
/**
 * Container start-time jitter between the extracted subtitle stream and the
 * media timeline (a few ms, e.g. MKV start_time 0.021). Cues ending inside this
 * window of the session start are leftovers from before the seek.
 */
const START_TOLERANCE_SEC = 0.05;

function parseTimestamp(value: string): number | null {
	const parts = value.split(':');
	if (parts.length === 2) {
		const minutes = Number(parts[0]);
		const seconds = Number(parts[1]);
		if (!Number.isFinite(minutes) || !Number.isFinite(seconds)) return null;
		return minutes * 60 + seconds;
	}
	if (parts.length === 3) {
		const hours = Number(parts[0]);
		const minutes = Number(parts[1]);
		const seconds = Number(parts[2]);
		if (!Number.isFinite(hours) || !Number.isFinite(minutes) || !Number.isFinite(seconds)) {
			return null;
		}
		return hours * 3600 + minutes * 60 + seconds;
	}
	return null;
}

function formatTimestamp(seconds: number): string {
	const clamped = Math.max(0, seconds);
	const totalMs = Math.round(clamped * 1000);
	const hours = Math.floor(totalMs / 3_600_000);
	const minutes = Math.floor((totalMs % 3_600_000) / 60_000);
	const secs = Math.floor((totalMs % 60_000) / 1000);
	const ms = totalMs % 1000;
	return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${String(ms).padStart(3, '0')}`;
}

/**
 * Subtract `offsetSec` from every cue timestamp. Cues that end at or before the
 * offset are dropped; a cue that straddles the offset starts at 0. Blocks that
 * are not cues (header, NOTE/STYLE) pass through untouched.
 */
export function shiftWebVtt(text: string, offsetSec: number): string {
	if (!(offsetSec > 0)) return text;
	const blocks = text.replace(/\r\n/g, '\n').trimEnd().split('\n\n');
	const out: string[] = [];
	for (const block of blocks) {
		if (!block.trim()) continue;
		const lines = block.split('\n');
		const timingIndex = lines.findIndex((line) => TIMING_LINE.test(line));
		if (timingIndex === -1) {
			out.push(block);
			continue;
		}
		const match = lines[timingIndex].match(TIMING_LINE);
		if (!match) continue;
		const start = parseTimestamp(match[1]);
		const end = parseTimestamp(match[2]);
		if (start === null || end === null) {
			out.push(block);
			continue;
		}
		if (end <= offsetSec + START_TOLERANCE_SEC) continue;
		const shifted = [...lines];
		shifted[timingIndex] =
			`${formatTimestamp(Math.max(0, start - offsetSec))} --> ` +
			`${formatTimestamp(end - offsetSec)}${match[3]}`;
		out.push(shifted.join('\n'));
	}
	return `${out.join('\n\n')}\n`;
}
