/**
 * Probe a single library file on demand and store the result as a scan does.
 *
 * Not every file row has a probe result: a library scan links an episode file
 * to its series without probing it, and probes a known file again only when
 * its size has changed.
 */

import { eq } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { episodeFiles, movieFiles } from '#lib/server/db/schema.js';
import { createChildLogger } from '#lib/logging/index.js';
import {
	recalculateMovieShortfall,
	recalculateSeriesShortfall
} from '#lib/server/languages/language-shortfall.js';
import { resolveLocalLibraryFile } from './local-file-resolver.js';
import { mediaInfoService } from './media-info.js';

const logger = createChildLogger({ logDomain: 'scans' as const });

type FileKind = 'movie' | 'episode';
type MediaInfo = (typeof movieFiles.$inferSelect)['mediaInfo'];

/** An import waits for the probe, and all other imports wait for that one. */
const MAX_WAIT_FOR_OTHERS_MS = 30_000;
/** Everything together, also a file system that does not answer. */
const MAX_DURATION_MS = 120_000;
/** A file that could not be probed is not tried again for this long. */
const FAILED_FILE_PAUSE_MS = 6 * 60 * 60 * 1000;
/** After a timeout no file is tried: the next one is probably on the same share. */
const TIMEOUT_PAUSE_MS = 15 * 60 * 1000;

const pausedFiles = new Map<string, number>();
let allPausedUntil = 0;

interface Attempt {
	/** Fires when the caller does not wait any longer. */
	signal: AbortSignal;
	/** Set when the attempt says nothing about the file: it was not its turn, or cancelled. */
	inconclusive: boolean;
	/** Why there is no result. */
	reason: string;
}

export interface LibraryFileProbe {
	mediaInfo: MediaInfo;
	/** Why there is no media info, for the log. */
	reason?: string;
}

/**
 * The media info is null when the file is gone, cannot be probed,
 * failed a short while ago or did not get its turn; then the row is left as it
 * is. Never throws, and takes no longer than `MAX_DURATION_MS`.
 */
export async function probeLibraryFile(
	kind: FileKind,
	fileId: string,
	signal?: AbortSignal
): Promise<LibraryFileProbe> {
	const now = Date.now();
	for (const [id, until] of pausedFiles) if (until <= now) pausedFiles.delete(id);
	if (signal?.aborted) return { mediaInfo: null, reason: 'cancelled' };
	if (now < allPausedUntil) return { mediaInfo: null, reason: 'a probe timed out shortly before' };
	if (pausedFiles.has(fileId)) return { mediaInfo: null, reason: 'it could not be probed before' };

	const controller = new AbortController();
	const attempt: Attempt = {
		signal: controller.signal,
		inconclusive: false,
		reason: 'the probe failed'
	};
	const stopped = new Promise<null>((resolve) =>
		controller.signal.addEventListener('abort', () => resolve(null), { once: true })
	);
	const timer = setTimeout(() => {
		allPausedUntil = Date.now() + TIMEOUT_PAUSE_MS;
		logger.warn({ kind, fileId }, 'Gave up probing a library file: no answer in time');
		attempt.reason = 'no answer in time';
		controller.abort();
	}, MAX_DURATION_MS);
	const cancel = () => {
		attempt.inconclusive = true;
		attempt.reason = 'cancelled';
		controller.abort();
	};
	signal?.addEventListener('abort', cancel, { once: true });

	const mediaInfo = await Promise.race([probeAndStore(kind, fileId, attempt), stopped]);
	clearTimeout(timer);
	signal?.removeEventListener('abort', cancel);
	if (!mediaInfo && !attempt.inconclusive) {
		pausedFiles.set(fileId, Date.now() + FAILED_FILE_PAUSE_MS);
	}
	return mediaInfo ? { mediaInfo } : { mediaInfo: null, reason: attempt.reason };
}

async function probeAndStore(kind: FileKind, fileId: string, attempt: Attempt): Promise<MediaInfo> {
	try {
		const file = await resolveLocalLibraryFile(kind, fileId);
		if (!file) {
			attempt.reason = 'it is not on the disk';
			return null;
		}
		const mediaInfo = await mediaInfoService.extractMediaInfo(file.absolutePath, {
			maxWaitMs: MAX_WAIT_FOR_OTHERS_MS,
			onWaitedOut: () => {
				attempt.inconclusive = true;
				attempt.reason = 'other probes took too long';
			},
			signal: attempt.signal
		});
		// The caller went on without an answer and may have replaced the file.
		if (!mediaInfo || attempt.signal.aborted) return null;

		const probed = { size: file.size, mediaInfo };
		if (kind === 'movie') {
			const [row] = await db
				.update(movieFiles)
				.set(probed)
				.where(eq(movieFiles.id, fileId))
				.returning({ movieId: movieFiles.movieId });
			if (row) await recalculateMovieShortfall(row.movieId);
		} else {
			const [row] = await db
				.update(episodeFiles)
				.set(probed)
				.where(eq(episodeFiles.id, fileId))
				.returning({ seriesId: episodeFiles.seriesId });
			if (row) await recalculateSeriesShortfall(row.seriesId);
		}
		return mediaInfo;
	} catch (error) {
		logger.warn(
			{ kind, fileId, error: error instanceof Error ? error.message : String(error) },
			'Could not probe a library file'
		);
		return null;
	}
}
