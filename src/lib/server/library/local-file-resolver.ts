/**
 * Resolve a library movie/episode file row to its on-disk path.
 *
 * The single owner of "fileId -> absolute path inside a managed root" used by
 * the streaming routes and the playback negotiation route. Never trusts a raw
 * path: the ID selects a DB row, the path is rebuilt from root folder + folder
 * + relative path, validated inside the managed roots and stat-checked.
 */

import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { episodeFiles, movieFiles, movies, rootFolders, series } from '#lib/server/db/schema.js';
import { isPathInsideManagedRoot } from '#lib/server/filesystem/path-guard.js';
import { getContentType } from '#lib/server/streaming/usenet/types.js';
import type { MediaInfoSummaryLike } from './stream-inventory.js';

export interface ResolvedLocalLibraryFile {
	kind: 'movie' | 'episode';
	fileId: string;
	relativePath: string;
	absolutePath: string;
	size: number;
	contentType: string;
	mediaInfo: MediaInfoSummaryLike | null;
}

/**
 * True when a library file row is a `.strm` stream shortcut (temporary
 * placeholder or permanent Stream/Watch file) rather than media bytes. The
 * shortcut text carries the streaming API key that authenticates playback -
 * the player reads the shortcut and resolves its target, exactly as a media
 * server would - but it must never be handed to the transcoder as if it were
 * a video file (playback negotiation refuses it).
 */
export function isStreamShortcut(
	file: Pick<ResolvedLocalLibraryFile, 'relativePath' | 'mediaInfo'>
): boolean {
	return (
		file.relativePath.toLowerCase().endsWith('.strm') || file.mediaInfo?.containerFormat === 'strm'
	);
}

export async function resolveLocalLibraryFile(
	kind: 'movie' | 'episode',
	fileId: string
): Promise<ResolvedLocalLibraryFile | null> {
	const row =
		kind === 'movie'
			? await db
					.select({
						relativePath: movieFiles.relativePath,
						mediaInfo: movieFiles.mediaInfo,
						folderPath: movies.path,
						rootFolderPath: rootFolders.path
					})
					.from(movieFiles)
					.innerJoin(movies, eq(movieFiles.movieId, movies.id))
					.innerJoin(rootFolders, eq(movies.rootFolderId, rootFolders.id))
					.where(eq(movieFiles.id, fileId))
					.get()
			: await db
					.select({
						relativePath: episodeFiles.relativePath,
						mediaInfo: episodeFiles.mediaInfo,
						folderPath: series.path,
						rootFolderPath: rootFolders.path
					})
					.from(episodeFiles)
					.innerJoin(series, eq(episodeFiles.seriesId, series.id))
					.innerJoin(rootFolders, eq(series.rootFolderId, rootFolders.id))
					.where(eq(episodeFiles.id, fileId))
					.get();

	if (!row) return null;

	const absolutePath = join(row.rootFolderPath, row.folderPath, row.relativePath);

	if (!(await isPathInsideManagedRoot(absolutePath))) return null;

	let stats: Awaited<ReturnType<typeof stat>>;
	try {
		// Not the synchronous call: on a share that hangs it would stop the server.
		stats = await stat(absolutePath);
	} catch {
		return null;
	}
	if (!stats.isFile()) return null;

	return {
		kind,
		fileId,
		relativePath: row.relativePath,
		absolutePath,
		size: stats.size,
		contentType: getContentType(row.relativePath),
		mediaInfo: (row.mediaInfo ?? null) as MediaInfoSummaryLike | null
	};
}
