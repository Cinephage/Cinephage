/**
 * Reads that go through a whole local video file: an embedded subtitle track
 * copied out or probed for its cue times, or the audio decoded for speech
 * detection. Each one reads every byte of the file, tens of gigabytes for a
 * remux.
 *
 * On spinning disks, several such reads at once make the heads seek from file
 * to file and every read slower, so they take turns: one at a time unless
 * SUBTITLE_MAX_VIDEO_READS allows more (fast SSD or NVMe storage). And as a
 * large file needs longer to read, its time limit follows its size instead of
 * being one fixed figure that every remux overruns.
 */

import { stat } from 'node:fs/promises';

/** Slowest read rate a whole-file read may run at before it is given up. */
export const MIN_VIDEO_READ_BYTES_PER_SECOND = 25 * 1024 * 1024;
/** No whole-file read runs longer than this, whatever the file's size. */
export const MAX_VIDEO_READ_TIMEOUT_MS = 3 * 60 * 60 * 1000;

const DEFAULT_MAX_VIDEO_READS = 1;

function maxVideoReads(): number {
	const parsed = Number(process.env.SUBTITLE_MAX_VIDEO_READS);
	return Number.isInteger(parsed) && parsed > 0 ? parsed : DEFAULT_MAX_VIDEO_READS;
}

let active = 0;
const waiting: Array<() => void> = [];

async function acquire(): Promise<void> {
	if (active < maxVideoReads()) {
		active++;
		return;
	}
	// The slot is handed over by release(): `active` stays as it is.
	await new Promise<void>((resolve) => waiting.push(resolve));
}

function release(): void {
	const next = waiting.shift();
	if (next) next();
	else active--;
}

/**
 * Runs a read of a whole video file once no other is running (or fewer than
 * SUBTITLE_MAX_VIDEO_READS). The wait does not count against the read's own
 * time limit: that starts with the read.
 */
export async function withVideoRead<T>(read: () => Promise<T>): Promise<T> {
	await acquire();
	try {
		return await read();
	} finally {
		release();
	}
}

/**
 * Time limit for reading the whole of `path`: the base limit, or longer for a
 * file too large to read within it at MIN_VIDEO_READ_BYTES_PER_SECOND, up to
 * MAX_VIDEO_READ_TIMEOUT_MS. A file that cannot be stat'ed keeps the base.
 */
export async function videoReadTimeoutMs(path: string, baseMs: number): Promise<number> {
	try {
		const { size } = await stat(path);
		const needed = Math.ceil((size / MIN_VIDEO_READ_BYTES_PER_SECOND) * 1000);
		return Math.min(MAX_VIDEO_READ_TIMEOUT_MS, Math.max(baseMs, needed));
	} catch {
		return baseMs;
	}
}
