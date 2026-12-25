/** Writes a live channel to a file until a given time, through whatever the provider does. */

import { mkdir, open, statfs } from 'node:fs/promises';
import { dirname } from 'node:path';
import { createChildLogger } from '#lib/logging/index.js';
import { ProviderBusyError } from '#lib/server/livetv/streaming/provider-busy.js';
import { openTsStream } from '#lib/server/livetv/streaming/StreamRequestHandler.js';
import type { RecordingProblem } from '#lib/shared/recordings.js';

const logger = createChildLogger({ module: 'LiveTvRecorder', logDomain: 'livetv' });

/** Left free on the disk: a full one also stops the database. */
const MIN_FREE_BYTES = 1024 ** 3;
const DISK_CHECK_MS = 60_000;
/** A live channel that sends nothing for this long is reopened. */
const STALL_MS = 45_000;
const RETRY_MS = 5_000;

/** What ends a recording for good, unlike a stream that is lost. */
export class RecordingStopped extends Error {
	constructor(
		readonly problem: RecordingProblem,
		options?: ErrorOptions
	) {
		super(problem, options);
	}
}

/** A file that cannot be written: the disk is full, or gone. */
function writeProblem(cause: unknown): RecordingStopped {
	if (cause instanceof RecordingStopped) return cause;
	const full = (cause as NodeJS.ErrnoException).code === 'ENOSPC';
	return new RecordingStopped(full ? 'disk_full' : 'no_folder', { cause });
}

export interface RecordOptions {
	lineupItemId: string;
	path: string;
	/** Asked again and again: the guide may move the end while it records. */
	endsAt: () => number;
	signal: AbortSignal;
	onProgress: (size: number) => void;
}

export interface RecordResult {
	/** Times the stream was lost and picked up again. */
	cuts: number;
	/** What went wrong last, for a recording that has nothing in it. */
	error: string | null;
}

async function assertFreeSpace(folder: string): Promise<void> {
	const { bavail, bsize } = await statfs(folder);
	if (bavail * bsize < MIN_FREE_BYTES) throw new RecordingStopped('disk_full');
}

function pause(ms: number, signal: AbortSignal): Promise<void> {
	return new Promise((resolve) => {
		if (signal.aborted) return resolve();
		const done = () => {
			clearTimeout(timer);
			signal.removeEventListener('abort', done);
			resolve();
		};
		const timer = setTimeout(done, ms);
		signal.addEventListener('abort', done);
	});
}

/**
 * Adds to the file when it exists, so a recording goes on after a restart.
 * Only throws when going on is pointless: no disk space, or no file.
 */
export async function recordChannel(options: RecordOptions): Promise<RecordResult> {
	const { lineupItemId, path, endsAt, signal, onProgress } = options;
	const folder = dirname(path);
	const file = await mkdir(folder, { recursive: true })
		.then(() => assertFreeSpace(folder))
		.then(() => open(path, 'a'))
		.catch((cause) => {
			throw writeProblem(cause);
		});
	let { size } = await file.stat();
	let checkedAt = Date.now();
	let cuts = 0;
	let error: string | null = null;
	const over = () => signal.aborted || Date.now() >= endsAt();

	try {
		while (!over()) {
			const attempt = new AbortController();
			let heardAt = Date.now();
			let received = false;
			let retryMs = RETRY_MS;
			const watch = setInterval(() => {
				if (over() || Date.now() - heardAt > STALL_MS) attempt.abort();
			}, 1000);

			try {
				const stream = await openTsStream(lineupItemId, AbortSignal.any([signal, attempt.signal]));
				for await (const chunk of stream) {
					try {
						await file.appendFile(chunk);
						if (Date.now() - checkedAt > DISK_CHECK_MS) {
							checkedAt = Date.now();
							await assertFreeSpace(folder);
						}
					} catch (cause) {
						throw writeProblem(cause);
					}
					heardAt = Date.now();
					received = true;
					onProgress((size += chunk.byteLength));
					if (over()) break;
				}
				error = received ? null : 'no_data';
			} catch (cause) {
				if (cause instanceof RecordingStopped) throw cause;
				error = cause instanceof Error ? cause.message : String(cause);
				if (cause instanceof ProviderBusyError) retryMs = Math.max(retryMs, cause.retryAfterMs);
			} finally {
				clearInterval(watch);
			}

			if (over()) break;
			logger.warn({ lineupItemId, received, error }, 'The channel was lost, opening it again');
			if (received) cuts++;
			await pause(Math.min(retryMs, endsAt() - Date.now()), signal);
		}
	} finally {
		await file.close();
	}
	return { cuts, error };
}
