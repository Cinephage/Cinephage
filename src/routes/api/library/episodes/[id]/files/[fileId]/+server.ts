import type { RequestHandler } from './$types.js';
import { db } from '#lib/server/db/index.js';
import { episodes, episodeFiles, series, rootFolders } from '#lib/server/db/schema.js';
import { refreshEpisodeCounts } from '#lib/server/library/episode-counts.js';
import { eq } from 'drizzle-orm';
import { rmdir } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import {
	deletePhysicalFile,
	isMissingFileError,
	isRootFolderAvailable
} from '#lib/server/downloadClients/import/FileTransfer.js';
import { getFileManagementSettings } from '#lib/server/settings/file-management.js';
import { libraryMediaEvents } from '#lib/server/library/LibraryMediaEvents.js';
import { createChildLogger } from '#lib/logging/index.js';

const logger = createChildLogger({ module: 'LibraryEpisodeFilesApi', logDomain: 'scans' });

/**
 * DELETE /api/library/episodes/[id]/files/[fileId]
 * Delete a specific file associated with an episode
 */
export const DELETE: RequestHandler = async ({ params }) => {
	try {
		const { id: episodeId, fileId } = params;

		// Get the episode to verify it exists
		const [episode] = await db
			.select({ id: episodes.id, seriesId: episodes.seriesId })
			.from(episodes)
			.where(eq(episodes.id, episodeId));

		if (!episode) {
			return Response.json({ success: false, error: 'Episode not found' }, { status: 404 });
		}

		// Get file with series and root folder info
		const [file] = await db
			.select({
				id: episodeFiles.id,
				relativePath: episodeFiles.relativePath,
				seriesId: episodeFiles.seriesId,
				episodeIds: episodeFiles.episodeIds,
				seriesPath: series.path,
				rootFolderPath: rootFolders.path,
				rootFolderReadOnly: rootFolders.readOnly
			})
			.from(episodeFiles)
			.innerJoin(series, eq(episodeFiles.seriesId, series.id))
			.leftJoin(rootFolders, eq(series.rootFolderId, rootFolders.id))
			.where(eq(episodeFiles.id, fileId));

		if (!file) {
			return Response.json({ success: false, error: 'File not found' }, { status: 404 });
		}

		// Verify this file is associated with the episode
		const fileEpisodeIds = file.episodeIds || [];
		if (!fileEpisodeIds.includes(episodeId)) {
			return Response.json(
				{ success: false, error: 'File is not associated with this episode' },
				{ status: 400 }
			);
		}

		// Block deletion from read-only folders
		if (file.rootFolderReadOnly) {
			return Response.json(
				{ success: false, error: 'Cannot delete files from read-only folder' },
				{ status: 400 }
			);
		}

		// Delete (or recycle) file from disk
		if (file.rootFolderPath && file.seriesPath && file.relativePath) {
			if (!(await isRootFolderAvailable(file.rootFolderPath))) {
				// Every file would count as gone, and its record would be lost.
				return Response.json(
					{ success: false, error: 'Root folder is empty or not available' },
					{ status: 409 }
				);
			}
			const fullPath = join(file.rootFolderPath, file.seriesPath, file.relativePath);
			try {
				const { recycleEnabled } = await getFileManagementSettings();
				await deletePhysicalFile(fullPath, recycleEnabled, file.rootFolderPath);
				logger.debug(
					{ fullPath, recycleEnabled },
					'[API] Removed episode file (recycled if enabled)'
				);
			} catch (diskError) {
				if (!isMissingFileError(diskError)) {
					// The file is still there, so its record stays as well.
					logger.warn(
						{
							fullPath,
							error: diskError instanceof Error ? diskError.message : String(diskError)
						},
						'[API] Could not delete episode file from disk'
					);
					return Response.json(
						{ success: false, error: 'Failed to delete the file from disk' },
						{ status: 500 }
					);
				}
				logger.debug({ fullPath }, '[API] Episode file was already gone from disk');
			}

			// Try to remove empty parent directories up to series folder
			const seriesFolder = join(file.rootFolderPath, file.seriesPath);
			let currentDir = dirname(fullPath);
			while (currentDir !== seriesFolder && currentDir.startsWith(seriesFolder)) {
				try {
					await rmdir(currentDir);
					logger.debug({ dir: currentDir }, '[API] Removed empty directory');
					currentDir = dirname(currentDir);
				} catch {
					// Directory not empty or doesn't exist
					break;
				}
			}
		}

		// Delete file record from database
		await db.delete(episodeFiles).where(eq(episodeFiles.id, fileId));

		// Update hasFile for all episodes that were covered by this file
		if (fileEpisodeIds.length > 0) {
			// Get all remaining files for this series
			const remainingFiles = await db
				.select({ episodeIds: episodeFiles.episodeIds })
				.from(episodeFiles)
				.where(eq(episodeFiles.seriesId, file.seriesId));

			// For each episode, check if it still has any files
			for (const epId of fileEpisodeIds) {
				const stillHasFile = remainingFiles.some(
					(f) => f.episodeIds && f.episodeIds.includes(epId)
				);

				if (!stillHasFile) {
					await db
						.update(episodes)
						.set({ hasFile: false, lastSearchTime: null })
						.where(eq(episodes.id, epId));
				}
			}
		}

		await refreshEpisodeCounts(file.seriesId);

		libraryMediaEvents.emitLibraryDataChanged({
			source: 'episode',
			reason: 'episode-file-deleted',
			entityId: file.seriesId
		});

		return Response.json({ success: true });
	} catch (error) {
		logger.error('[API] Error deleting episode file', error instanceof Error ? error : undefined);
		return Response.json(
			{
				success: false,
				error: error instanceof Error ? error.message : 'Failed to delete file'
			},
			{ status: 500 }
		);
	}
};
