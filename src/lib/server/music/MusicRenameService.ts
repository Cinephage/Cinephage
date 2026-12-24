/**
 * Rename preview + execution for music files.
 *
 * Movies and episodes rename through `RenamePreviewService`, which is built on
 * their file tables and TMDB metadata. This is the same contract for music -
 * file renames only, never folder moves - named by the music track format.
 * `.strm` shortcuts rename like any file: their indexed path moves with them,
 * which is where the shortcut writer and media server stamping look.
 */

import { db } from '#lib/server/db/index.js';
import { albums, artists, tracks, trackFiles } from '#lib/server/db/schema.js';
import { and, eq, inArray, ne } from 'drizzle-orm';
import { dirname, extname, join } from 'node:path';
import { existsSync } from 'node:fs';
import { createChildLogger } from '#lib/logging/index.js';
import type { MusicNamingInfo } from '#lib/server/library/naming/NamingService.js';
import type {
	RenamePreviewItem,
	RenamePreviewResult,
	RenameExecuteResult
} from '#lib/library/naming/types.js';
import { libraryOperationLock } from '../library/library-operation-lock.js';
import { moveFile } from '#lib/server/downloadClients/import/FileTransfer.js';
import { musicTrackFileName } from './naming.js';
import { musicNamingInfo } from './naming-info.js';
import { namingSettingsService } from '#lib/server/library/naming/NamingSettingsService.js';
import { getMediaBrowserNotifier } from '#lib/server/notifications/mediabrowser/MediaBrowserNotifier.js';
import { invalidateTrackStream } from './playback/resolver.js';
import { recordMusicRenameFailure } from './music-reports.js';

const logger = createChildLogger({ logDomain: 'scans' as const });

function emptyPreview(): RenamePreviewResult {
	return {
		willChange: [],
		alreadyCorrect: [],
		collisions: [],
		errors: [],
		totalFiles: 0,
		totalWillChange: 0,
		totalAlreadyCorrect: 0,
		totalCollisions: 0,
		totalErrors: 0
	};
}

export class MusicRenameService {
	/** Dry run for every file of every album by one artist. */
	previewArtist(artistId: string): RenamePreviewResult {
		const merged = emptyPreview();
		const rows = db
			.select({ id: albums.id })
			.from(albums)
			.where(eq(albums.artistId, artistId))
			.all();
		for (const { id } of rows) {
			const preview = this.previewAlbum(id);
			for (const key of ['willChange', 'alreadyCorrect', 'collisions', 'errors'] as const) {
				merged[key].push(...preview[key]);
			}
			merged.totalFiles += preview.totalFiles;
		}
		merged.totalWillChange = merged.willChange.length;
		merged.totalAlreadyCorrect = merged.alreadyCorrect.length;
		merged.totalCollisions = merged.collisions.length;
		merged.totalErrors = merged.errors.length;
		return merged;
	}

	/** Dry run for one album's files. */
	previewAlbum(albumId: string): RenamePreviewResult {
		const result = emptyPreview();
		const album = db.select().from(albums).where(eq(albums.id, albumId)).get();
		if (!album) return result;

		const artist = album.artistId
			? db.select().from(artists).where(eq(artists.id, album.artistId)).get()
			: undefined;
		const mediaTitle = artist ? `${artist.name} - ${album.title}` : album.title;
		const files = db.select().from(trackFiles).where(eq(trackFiles.albumId, albumId)).all();
		const trackRows = db.select().from(tracks).where(eq(tracks.albumId, albumId)).all();
		const multiDisc = trackRows.some((track) => (track.discNumber ?? 1) > 1);
		const trackById = new Map(trackRows.map((track) => [track.id, track]));

		// Two album entries can point into one folder. Moving a file both of them
		// index would leave the other entry pointing at nothing.
		const sharedPaths = new Set(
			album.path
				? db
						.select({ relativePath: trackFiles.relativePath })
						.from(trackFiles)
						.innerJoin(albums, eq(trackFiles.albumId, albums.id))
						.where(and(eq(albums.path, album.path), ne(albums.id, albumId)))
						.all()
						.map((row) => row.relativePath)
				: []
		);

		for (const file of files) {
			result.totalFiles++;
			const track = trackById.get(file.trackId ?? '');
			const info = musicNamingInfo(album, artist, track, { multiDisc, file });
			const item = this.buildItem(album, mediaTitle, file, track && info);
			if (sharedPaths.has(file.relativePath)) {
				item.status = 'error';
				item.error = 'File is shared with another album entry in the same folder';
			}
			if (item.status === 'error') {
				result.errors.push(item);
				result.totalErrors++;
			} else if (item.status === 'collision') {
				result.collisions.push(item);
				result.totalCollisions++;
			} else if (item.currentRelativePath === item.newRelativePath) {
				item.status = 'already_correct';
				result.alreadyCorrect.push(item);
				result.totalAlreadyCorrect++;
			} else {
				item.status = 'will_change';
				result.willChange.push(item);
				result.totalWillChange++;
			}
		}

		// Two tracks resolving to the same name would overwrite each other.
		const byTarget = new Map<string, RenamePreviewItem[]>();
		for (const item of result.willChange) {
			const list = byTarget.get(item.newFullPath) ?? [];
			list.push(item);
			byTarget.set(item.newFullPath, list);
		}
		for (const [target, items] of byTarget) {
			if (items.length < 2) continue;
			for (const item of items) {
				item.status = 'collision';
				item.collisionsWith = items
					.filter((other) => other.fileId !== item.fileId)
					.map((other) => other.fileId);
				const index = result.willChange.indexOf(item);
				if (index >= 0) result.willChange.splice(index, 1);
				result.totalWillChange--;
				result.collisions.push(item);
				result.totalCollisions++;
			}
			logger.warn({ albumId, target, count: items.length }, '[MusicRename] duplicate target');
		}

		return result;
	}

	/** Move the chosen files and record their new relative paths. */
	async executeRenames(
		fileIds: string[],
		options: { report?: boolean } = {}
	): Promise<RenameExecuteResult> {
		const result = await libraryOperationLock.withLock('rename', () => this.executeLocked(fileIds));
		if (options.report !== false) {
			for (const failed of result.results) {
				if (failed.success || !failed.oldPath) continue;
				recordMusicRenameFailure({
					fileId: failed.fileId,
					sourcePath: failed.oldPath,
					intendedPath: failed.newPath,
					error: failed.error ?? 'Rename failed'
				});
			}
		}
		return result;
	}

	private async executeLocked(fileIds: string[]): Promise<RenameExecuteResult> {
		const touchedAlbums = new Set<string>();
		const touchedFolders = new Set<string>();
		const result: RenameExecuteResult = {
			success: true,
			processed: 0,
			succeeded: 0,
			failed: 0,
			results: [],
			warnings: []
		};
		if (fileIds.length === 0) return result;

		const files = db.select().from(trackFiles).where(inArray(trackFiles.id, fileIds)).all();
		const albumIds = [...new Set(files.map((file) => file.albumId))];
		const previews = new Map<string, RenamePreviewItem>();
		for (const albumId of albumIds) {
			const preview = this.previewAlbum(albumId);
			for (const item of [...preview.willChange, ...preview.errors, ...preview.collisions]) {
				previews.set(item.fileId, item);
			}
		}

		for (const fileId of fileIds) {
			result.processed++;
			const item = previews.get(fileId);
			if (!item) {
				result.failed++;
				result.results.push({
					fileId,
					mediaType: 'music',
					success: false,
					oldPath: '',
					newPath: '',
					error: 'File does not belong to a music album'
				});
				continue;
			}

			if (item.status !== 'will_change') {
				result.failed++;
				result.results.push({
					fileId,
					mediaType: 'music',
					success: false,
					oldPath: item.currentFullPath,
					newPath: item.newFullPath,
					error: item.error ?? `Rename not possible (${item.status})`
				});
				continue;
			}

			if (!existsSync(item.currentFullPath)) {
				result.failed++;
				result.results.push({
					fileId,
					mediaType: 'music',
					success: false,
					oldPath: item.currentFullPath,
					newPath: item.newFullPath,
					error: 'Source file is missing'
				});
				continue;
			}

			if (existsSync(item.newFullPath)) {
				result.failed++;
				result.results.push({
					fileId,
					mediaType: 'music',
					success: false,
					oldPath: item.currentFullPath,
					newPath: item.newFullPath,
					error: 'Target file already exists'
				});
				continue;
			}

			const moved = await moveFile(item.currentFullPath, item.newFullPath);
			if (!moved.success) {
				result.failed++;
				result.results.push({
					fileId,
					mediaType: 'music',
					success: false,
					oldPath: item.currentFullPath,
					newPath: item.newFullPath,
					error: moved.error ?? 'Move failed'
				});
				continue;
			}

			db.update(trackFiles)
				.set({ relativePath: item.newRelativePath })
				.where(eq(trackFiles.id, fileId))
				.run();

			touchedAlbums.add(item.mediaId);
			touchedFolders.add(dirname(item.newFullPath));
			result.succeeded++;
			result.results.push({
				fileId,
				mediaType: 'music',
				success: true,
				oldPath: item.currentFullPath,
				newPath: item.newFullPath
			});
		}

		// The file names changed under the media server and under the cached
		// stream URLs. Tell the first and drop the second.
		for (const albumId of touchedAlbums) {
			const albumTracks = db
				.select({ id: tracks.id })
				.from(tracks)
				.where(eq(tracks.albumId, albumId))
				.all();
			for (const track of albumTracks) invalidateTrackStream(track.id);
		}
		for (const folder of touchedFolders) {
			getMediaBrowserNotifier().queueUpdate(folder, 'Modified', 'rename');
		}

		result.success = result.failed === 0;
		return result;
	}

	private buildItem(
		album: typeof albums.$inferSelect,
		mediaTitle: string,
		file: typeof trackFiles.$inferSelect,
		info: MusicNamingInfo | undefined
	): RenamePreviewItem {
		const albumPath = album.path ?? '';
		const currentParentPath = join(albumPath, dirname(file.relativePath));
		const currentFullPath = join(albumPath, file.relativePath);
		const base = {
			fileId: file.id,
			mediaType: 'music' as const,
			mediaId: album.id,
			mediaTitle,
			currentParentPath,
			currentRelativePath: file.relativePath,
			currentFullPath,
			newParentPath: currentParentPath,
			newRelativePath: file.relativePath,
			newFullPath: currentFullPath
		};

		if (!albumPath) {
			return { ...base, status: 'error', error: 'Album has no folder on disk' };
		}
		const name =
			info &&
			musicTrackFileName(info, extname(file.relativePath), namingSettingsService.getConfigSync());
		if (!name) {
			return { ...base, status: 'error', error: 'File is not linked to a track' };
		}

		const newRelativePath = join(dirname(file.relativePath), name);
		const newFullPath = join(albumPath, newRelativePath);
		const existsAtTarget = existsSync(newFullPath) && newFullPath !== currentFullPath;

		return {
			...base,
			newRelativePath,
			newFullPath,
			status: existsAtTarget ? 'collision' : 'will_change'
		};
	}
}

export const musicRenameService = new MusicRenameService();
