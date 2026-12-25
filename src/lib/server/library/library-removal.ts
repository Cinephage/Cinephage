/**
 * What happens to an entity's footprint when it leaves the library: its files
 * on disk and its queued downloads.
 *
 * The movie and series DELETE handlers each carried these blocks. The disk
 * block holds a safety rule - an entity tracked AT the root must remove its own
 * files, never the directory, or the whole library goes with it - and a rule
 * that important should not exist twice. The same is true of the queue and
 * Unmatched-tab releases: single and batch removal must leave the same footprint.
 */

import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { downloadHistory, downloadQueue, movies, series } from '#lib/server/db/schema.js';
import {
	deleteDirectoryWithinRoot,
	deleteFilesWithinRoot,
	namesRootItself
} from '#lib/server/filesystem/delete-helpers.js';
import { getDownloadClientManager } from '#lib/server/downloadClients/DownloadClientManager.js';
import { acquisitionService } from '#lib/server/acquisition/AcquisitionService.js';
import { deleteAllAlternateTitles } from '#lib/server/services/index.js';
import { libraryMediaEvents } from '#lib/server/library/LibraryMediaEvents.js';
import { createChildLogger } from '#lib/logging/index.js';

const logger = createChildLogger({ module: 'LibraryRemoval', logDomain: 'scans' });

export type LibraryEntityKind = 'movie' | 'series';

/** A library entry an operation acts on: the movie or series row itself. */
export interface LibraryEntityRef {
	kind: LibraryEntityKind;
	id: string;
}

export interface EntityOnDisk {
	/** Used in log lines only. */
	kind: LibraryEntityKind;
	rootFolderPath: string | null;
	entityPath: string | null;
	/** File paths relative to `entityPath`. */
	relativePaths: string[];
}

/**
 * Delete the entity's folder, or only its own files when the entity is tracked
 * at the library root itself.
 */
export async function removeEntityFromDisk(
	entity: EntityOnDisk
): Promise<'folder' | 'files' | 'none'> {
	const { rootFolderPath, entityPath } = entity;
	if (!rootFolderPath || !entityPath) return 'none';

	if (namesRootItself(rootFolderPath, entityPath)) {
		const removed = await deleteFilesWithinRoot(
			rootFolderPath,
			entity.relativePaths.map((relativePath) => join(entityPath, relativePath))
		);
		logger.debug(
			{ kind: entity.kind, count: removed.length },
			'[API] Removed root-level files without deleting the library root'
		);
		return 'files';
	}

	const folder = await deleteDirectoryWithinRoot(rootFolderPath, entityPath);
	logger.debug(
		{ kind: entity.kind, folder },
		'[API] Removed library entity folder and all contents'
	);
	return 'folder';
}

/**
 * Drop the entity's row and what the database does not drop with it. Its files
 * and its downloads are the caller's business.
 */
export async function forgetEntity(entity: LibraryEntityRef): Promise<void> {
	const isMovie = entity.kind === 'movie';
	// The activity trail outlives the title: its link becomes null with the row.
	await db
		.update(downloadHistory)
		.set({ status: 'removed', statusReason: null })
		.where(eq(isMovie ? downloadHistory.movieId : downloadHistory.seriesId, entity.id));
	await deleteAllAlternateTitles(entity.kind, entity.id);
	if (isMovie) {
		await db.delete(movies).where(eq(movies.id, entity.id));
		libraryMediaEvents.emitMovieUpdated(entity.id);
	} else {
		await db.delete(series).where(eq(series.id, entity.id));
		libraryMediaEvents.emitSeriesUpdated(entity.id);
	}
}

export interface QueuedDownload {
	id: string;
	downloadClientId: string | null;
	protocol: string | null;
	infoHash: string | null;
	downloadId: string | null;
}

/**
 * Stop each queued download on its client, release the acquisition slot, then
 * drop the queue row. Cancelling the intent first keeps the slot from leaking
 * until restart.
 */
export async function cancelQueuedDownloads(items: QueuedDownload[]): Promise<void> {
	for (const item of items) {
		if (item.downloadClientId) {
			try {
				// Torrent clients key on the hash; usenet on the download id.
				const clientDownloadId =
					item.protocol === 'torrent'
						? item.infoHash || item.downloadId
						: item.downloadId || item.infoHash;

				if (clientDownloadId) {
					const clientInstance = await getDownloadClientManager().getClientInstance(
						item.downloadClientId
					);
					if (clientInstance) {
						await clientInstance.removeDownload(clientDownloadId, true);
					}
				}
			} catch (err) {
				logger.warn(
					{ queueItemId: item.id, error: err instanceof Error ? err.message : 'Unknown' },
					'[API] Failed to remove download from client'
				);
			}
		}

		acquisitionService.cancelByQueueId(item.id, 'media removed from library');
		await db.delete(downloadQueue).where(eq(downloadQueue.id, item.id));
	}
}

export interface UnmatchedRelease {
	released: number;
	heldBack: number;
}

/**
 * Release the client-side tracking the Unmatched tab enrolled for this entity,
 * so its torrent resurfaces there instead of disappearing with the library row.
 * Only rows the Unmatched flow stamped with `origin` qualify; a real grab (even
 * an arr_push one, which has no indexer id) is never touched.
 */
export function releaseUnmatchedTracking(
	entity: LibraryEntityRef,
	reason = 'files unmatched from library'
): UnmatchedRelease {
	return acquisitionService.releaseUnmatchedQueueItems(
		entity.kind === 'movie' ? { movieId: entity.id } : { seriesId: entity.id },
		reason
	);
}

/**
 * Stop the entity's queued downloads on their clients, release their acquisition
 * slots, then drop the rows. Returns how many rows were handled.
 */
export async function cancelEntityDownloads(entity: LibraryEntityRef): Promise<number> {
	const rows = await db
		.select()
		.from(downloadQueue)
		.where(
			entity.kind === 'movie'
				? eq(downloadQueue.movieId, entity.id)
				: eq(downloadQueue.seriesId, entity.id)
		);

	if (rows.length === 0) return 0;
	await cancelQueuedDownloads(rows);
	return rows.length;
}
