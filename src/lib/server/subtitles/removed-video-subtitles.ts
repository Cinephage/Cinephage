/**
 * Subtitle cleanup for a video file that is being removed or replaced.
 *
 * Subtitle status is tracked per movie or episode, not per video file. A sidecar
 * left behind by the old file would therefore count for its replacement, and no
 * matching subtitle would be searched for.
 */

import { readdir } from 'node:fs/promises';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { eq, inArray } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { subtitles } from '#lib/server/db/schema.js';
import { deletePhysicalFile } from '#lib/server/downloadClients/import/FileTransfer.js';
import { isVideoFile } from '#lib/server/library/media-info.js';
import { createChildLogger } from '#lib/logging/index.js';
import { isValidLanguageCode } from '#lib/shared/languages.js';
import { isSubtitleExtension, VARIANT_FLAG_TOKENS } from './subtitle-content';
import { resolveStoredSubtitlePaths } from './subtitle-paths';

const logger = createChildLogger({ logDomain: 'subtitles' as const });

/** Image subtitle files that come with, or instead of, a text one. */
const IMAGE_SUBTITLE_EXTENSIONS = new Set(['.idx', '.sup']);

export interface RemovedVideo {
	/** Absolute path of the video, which must already be gone from disk. */
	videoPath: string;
	rootFolderPath: string;
	recycleEnabled: boolean;
	owner: { movieId: string } | { episodeIds: string[] };
}

/**
 * Delete (or recycle) the subtitles named after a removed video, with their rows.
 * Best effort: a subtitle that can't be removed is logged and keeps its row, and
 * so does any row whose file can't be resolved (the subtitle scan prunes those).
 */
export async function deleteSubtitlesOfRemovedVideo(video: RemovedVideo): Promise<void> {
	const removed = new Set<string>();
	try {
		for (const path of await findSubtitlesOf(video.videoPath)) {
			try {
				await deletePhysicalFile(path, video.recycleEnabled, video.rootFolderPath);
				removed.add(resolve(path));
			} catch (error) {
				logger.warn({ path, err: error }, 'Failed to delete subtitle of removed video');
			}
		}
		if (removed.size === 0) return;

		await deleteSubtitleRows(video.owner, removed);
		logger.info(
			{ videoPath: video.videoPath, subtitles: [...removed] },
			'Deleted subtitles of removed video'
		);
	} catch (error) {
		logger.warn(
			{ videoPath: video.videoPath, subtitles: [...removed], err: error },
			'Failed to clean up subtitles of removed video'
		);
	}
}

async function findSubtitlesOf(videoPath: string): Promise<string[]> {
	const directory = dirname(videoPath);
	const stem = stemOf(videoPath);
	const entries = await readdir(directory).catch((error: NodeJS.ErrnoException) => {
		if (error.code === 'ENOENT') return [];
		throw error;
	});

	// A remaining video with the same name (other container) or a longer one
	// (`Movie.Extended` next to `Movie`) is the better owner of its subtitles.
	const otherOwners = entries
		.filter((name) => isVideoFile(name))
		.map(stemOf)
		.filter((other) => other.startsWith(stem));

	return entries
		.filter((name) => {
			const extension = extname(name).toLowerCase();
			if (!isSubtitleExtension(extension) && !IMAGE_SUBTITLE_EXTENSIONS.has(extension)) {
				return false;
			}
			const subtitleStem = stemOf(name);
			return (
				subtitleStem.startsWith(stem) &&
				isSubtitleSuffix(subtitleStem.slice(stem.length)) &&
				!otherOwners.some((other) => subtitleStem.startsWith(other))
			);
		})
		.map((name) => join(directory, name));
}

/**
 * Whether only language tags, flags and counters (`.en`, `.pt-br.forced`, `.en.2`)
 * follow the video's name. Anything else, such as `.WEB-GRP`, means that the
 * subtitle was made for another release.
 */
function isSubtitleSuffix(suffix: string): boolean {
	if (suffix === '') return true;
	const [beforeFirstDot, ...tokens] = suffix.split('.');
	return (
		beforeFirstDot === '' &&
		tokens.every(
			(token) =>
				VARIANT_FLAG_TOKENS.has(token) || /^\d{1,2}$/.test(token) || isValidLanguageCode(token)
		)
	);
}

async function deleteSubtitleRows(
	owner: RemovedVideo['owner'],
	removedPaths: ReadonlySet<string>
): Promise<void> {
	const rows = await db
		.select()
		.from(subtitles)
		.where(
			'movieId' in owner
				? eq(subtitles.movieId, owner.movieId)
				: inArray(subtitles.episodeId, owner.episodeIds)
		);
	const resolved = await resolveStoredSubtitlePaths(rows);
	const staleIds = rows
		.filter((row) => {
			const path = resolved.get(row.id);
			return path && removedPaths.has(resolve(path));
		})
		.map((row) => row.id);
	if (staleIds.length > 0) {
		await db.delete(subtitles).where(inArray(subtitles.id, staleIds));
	}
}

/** Lower-cased file name without its extension. */
function stemOf(path: string): string {
	return basename(path, extname(path)).toLowerCase();
}
