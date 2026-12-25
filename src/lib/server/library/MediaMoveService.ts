import { setImmediate } from 'node:timers';
import { createChildLogger } from '#lib/logging/index.js';
import { db } from '#lib/server/db/index.js';
import {
	albums,
	episodeFiles,
	movieFiles,
	movies,
	rootFolders,
	series,
	taskHistory,
	trackFiles
} from '#lib/server/db/schema.js';
import { and, inArray, eq, like } from 'drizzle-orm';
import { getTaskHistoryService } from '#lib/server/tasks/TaskHistoryService.js';
import { activityStreamEvents } from '#lib/server/activity/ActivityStreamEvents.js';
import { libraryMediaEvents } from './LibraryMediaEvents.js';
import {
	moveDirectoryWithinRoots,
	removeMovedSource,
	removeMovedSourceRest,
	removeUnfinishedCopy
} from '#lib/server/filesystem/move-helpers.js';
import { getMediaBrowserNotifier } from '#lib/server/notifications/mediabrowser/index.js';
import { getLibraryEntityService } from './LibraryEntityService.js';
import { libraryOperationLock } from './library-operation-lock.js';
import { diskScanService } from './disk-scan.js';

const logger = createChildLogger({ module: 'MediaMoveService' });

type MoveMediaKind = 'movie' | 'series' | 'album' | 'artist';
const MOVE_KINDS: MoveMediaKind[] = ['movie', 'series', 'album', 'artist'];

export interface EnqueueMediaMoveInput {
	mediaType: MoveMediaKind;
	mediaId: string;
	mediaTitle: string;
	relativePath: string;
	sourceRootFolderId: string;
	destinationRootFolderId: string;
}

interface ParsedMoveTaskId {
	mediaType: MoveMediaKind;
	mediaId: string;
}

function buildMoveTaskId(mediaType: MoveMediaKind, mediaId: string): string {
	return `media-move:${mediaType}:${mediaId}`;
}

export function parseMoveTaskId(taskId: string): ParsedMoveTaskId | null {
	if (!taskId.startsWith('media-move:')) return null;
	const parts = taskId.split(':');
	if (parts.length !== 3) return null;
	const mediaType = parts[1];
	const mediaId = parts[2];
	if (!MOVE_KINDS.includes(mediaType as MoveMediaKind) || !mediaId) return null;
	return { mediaType: mediaType as MoveMediaKind, mediaId };
}

/** Bytes in the library files that travelled with the move, for Activity. */
function movedSize(kind: MoveMediaKind, mediaId: string): number | null {
	try {
		const rows =
			kind === 'movie'
				? db
						.select({ size: movieFiles.size })
						.from(movieFiles)
						.where(eq(movieFiles.movieId, mediaId))
						.all()
				: kind === 'series'
					? db
							.select({ size: episodeFiles.size })
							.from(episodeFiles)
							.where(eq(episodeFiles.seriesId, mediaId))
							.all()
					: db
							.select({ size: trackFiles.sizeBytes })
							.from(trackFiles)
							.innerJoin(albums, eq(trackFiles.albumId, albums.id))
							.where(eq(kind === 'album' ? albums.id : albums.artistId, mediaId))
							.all();
		return rows.reduce((total, row) => total + (row.size ?? 0), 0) || null;
	} catch (error) {
		logger.warn({ error, mediaId }, '[MediaMoveService] Could not total the moved files');
		return null;
	}
}

class MediaMoveService {
	private static instance: MediaMoveService | null = null;

	static getInstance(): MediaMoveService {
		if (!MediaMoveService.instance) {
			MediaMoveService.instance = new MediaMoveService();
		}
		return MediaMoveService.instance;
	}

	async enqueueMove(input: EnqueueMediaMoveInput): Promise<{ taskId: string; historyId: string }> {
		const taskHistoryService = getTaskHistoryService();
		const taskId = buildMoveTaskId(input.mediaType, input.mediaId);

		const historyId = await taskHistoryService.startTask(taskId);
		await db
			.update(taskHistory)
			.set({
				results: {
					kind: 'media_move',
					mediaType: input.mediaType,
					mediaId: input.mediaId,
					mediaTitle: input.mediaTitle,
					relativePath: input.relativePath,
					sourceRootFolderId: input.sourceRootFolderId,
					destinationRootFolderId: input.destinationRootFolderId
				}
			})
			.where(eq(taskHistory.id, historyId));
		this.emitActivityRefresh();

		setImmediate(() => {
			void this.executeMoveTask(taskId, historyId, input);
		});

		return { taskId, historyId };
	}

	/**
	 * Called once at startup, before the interrupted runs are closed: a move that
	 * was copying to another disk leaves its unfinished copy there, or a source
	 * that it was deleting. The removal itself is not waited for, a slow disk must
	 * not hold the startup back.
	 */
	async cleanUpInterruptedMoves(): Promise<void> {
		const interrupted = await db
			.select({ taskId: taskHistory.taskId, results: taskHistory.results })
			.from(taskHistory)
			.where(and(eq(taskHistory.status, 'running'), like(taskHistory.taskId, 'media-move:%')));

		for (const { taskId, results } of interrupted) {
			const { relativePath, sourceRootFolderId, destinationRootFolderId } = results ?? {};
			if (typeof relativePath !== 'string') continue;

			for (const [rootFolderId, remove] of [
				[destinationRootFolderId, removeUnfinishedCopy],
				[sourceRootFolderId, removeMovedSourceRest]
			] as const) {
				if (typeof rootFolderId !== 'string') continue;
				const [root] = await db
					.select({ path: rootFolders.path })
					.from(rootFolders)
					.where(eq(rootFolders.id, rootFolderId));
				if (!root) continue;

				// Under the lock of the moves: a new try writes to the same folder.
				void libraryOperationLock
					.withLock('move', () => remove(root.path, relativePath))
					.then((removed) => {
						if (!removed) return;
						logger.info(
							{ taskId, root: root.path, relativePath },
							'[MediaMoveService] Removed what an interrupted move left'
						);
					})
					.catch((error) =>
						logger.warn(
							{ taskId, root: root.path, relativePath, err: error },
							'[MediaMoveService] Could not remove what an interrupted move left'
						)
					);
			}
		}
	}

	private async executeMoveTask(
		taskId: string,
		historyId: string,
		input: EnqueueMediaMoveInput
	): Promise<void> {
		return libraryOperationLock.withLock('move', () =>
			this.executeMoveTaskLocked(taskId, historyId, input)
		);
	}

	private async executeMoveTaskLocked(
		taskId: string,
		historyId: string,
		input: EnqueueMediaMoveInput
	): Promise<void> {
		const taskHistoryService = getTaskHistoryService();
		try {
			if (diskScanService.scanning) {
				throw new Error(
					'A library scan is in progress; the move was not started. Retry after the scan completes.'
				);
			}

			if (input.mediaType === 'album' || input.mediaType === 'artist') {
				// Loaded on demand: it brings the whole music import pipeline with it.
				const { moveMusicFolders } = await import('#lib/server/music/music-relocate.js');
				const moved = await moveMusicFolders({ ...input, mediaType: input.mediaType });
				await taskHistoryService.completeTask(historyId, {
					kind: 'media_move',
					...input,
					mode: moved.mode,
					sourcePath: moved.sourcePath,
					destPath: moved.destPath,
					size: movedSize(input.mediaType, input.mediaId)
				});
				return;
			}

			const folders = await db
				.select({
					id: rootFolders.id,
					path: rootFolders.path,
					readOnly: rootFolders.readOnly
				})
				.from(rootFolders)
				.where(inArray(rootFolders.id, [input.sourceRootFolderId, input.destinationRootFolderId]));

			const sourceRoot = folders.find((folder) => folder.id === input.sourceRootFolderId);
			const destinationRoot = folders.find((folder) => folder.id === input.destinationRootFolderId);

			if (!sourceRoot?.path || !destinationRoot?.path) {
				throw new Error('Source or destination root folder path is missing');
			}
			if (destinationRoot.readOnly) {
				throw new Error('Cannot move media to read-only root folder');
			}

			const moved = await moveDirectoryWithinRoots(
				sourceRoot.path,
				input.relativePath,
				destinationRoot.path
			);
			const destinationLibrary = await getLibraryEntityService().resolveOwningLibraryForRootFolder(
				input.destinationRootFolderId,
				input.mediaType === 'movie' ? 'movie' : 'tv'
			);

			if (input.mediaType === 'movie') {
				await db
					.update(movies)
					.set({
						rootFolderId: input.destinationRootFolderId,
						libraryId: destinationLibrary.id
					})
					.where(eq(movies.id, input.mediaId));
				libraryMediaEvents.emitMovieUpdated(input.mediaId);
			} else {
				await db
					.update(series)
					.set({
						rootFolderId: input.destinationRootFolderId,
						libraryId: destinationLibrary.id
					})
					.where(eq(series.id, input.mediaId));
				libraryMediaEvents.emitSeriesUpdated(input.mediaId);
			}

			// Only now: cut before, the library would point to a folder that is half
			// deleted, and the finished copy would refuse every later try.
			if (moved.mode === 'copy-delete') {
				await removeMovedSource(sourceRoot.path, input.relativePath).catch((error) =>
					logger.warn(
						{ taskId, sourcePath: moved.sourcePath, err: error },
						'[MediaMoveService] Moved, but the old folder could not be deleted'
					)
				);
			}

			// The media physically moved roots, which no scan of either root will
			// fully explain (source scan sees a deletion, destination an addition).
			// Notify both paths as a rename so Jellyfin/Emby/Plex reconcile -
			// Deleted for the old path, Modified for the new one. Different paths,
			// so both survive the notifier's per-path dedup.
			const notifier = getMediaBrowserNotifier();
			notifier.queueUpdate(moved.sourcePath, 'Deleted', 'rename');
			notifier.queueUpdate(moved.destPath, 'Modified', 'rename');

			await taskHistoryService.completeTask(historyId, {
				kind: 'media_move',
				mediaType: input.mediaType,
				mediaId: input.mediaId,
				mediaTitle: input.mediaTitle,
				mode: moved.mode,
				sourcePath: moved.sourcePath,
				destPath: moved.destPath,
				size: movedSize(input.mediaType, input.mediaId),
				sourceRootFolderId: input.sourceRootFolderId,
				destinationRootFolderId: input.destinationRootFolderId
			});

			logger.info(
				{
					taskId,
					historyId,
					mediaType: input.mediaType,
					mediaId: input.mediaId,
					mode: moved.mode
				},
				'[MediaMoveService] Root-folder move completed'
			);
		} catch (error) {
			const message = error instanceof Error ? error.message : 'Unknown move error';
			await taskHistoryService.failTask(historyId, [message]);
			logger.error(
				{
					taskId,
					historyId,
					mediaType: input.mediaType,
					mediaId: input.mediaId,
					error: message
				},
				'[MediaMoveService] Root-folder move failed'
			);
		} finally {
			this.emitActivityRefresh();
		}
	}

	private emitActivityRefresh(): void {
		activityStreamEvents.emitRefresh({
			action: 'media_move',
			timestamp: new Date().toISOString()
		});
	}
}

export const mediaMoveService = MediaMoveService.getInstance();
