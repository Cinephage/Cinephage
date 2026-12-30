import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import {
	albums,
	artists,
	rootFolders,
	trackFiles,
	tracks,
	unmatchedFiles
} from '#lib/server/db/schema.js';
import { isPathInsideManagedRoot } from '#lib/server/filesystem/path-guard.js';
import { deletePhysicalFile } from '#lib/server/downloadClients/import/FileTransfer.js';
import { getFileManagementSettings } from '#lib/server/settings/file-management.js';
import { getMediaBrowserNotifier } from '#lib/server/notifications/mediabrowser/MediaBrowserNotifier.js';
import { createChildLogger } from '#lib/logging/index.js';
import { ValidationError } from '#lib/errors/index.js';
import { invalidateTrackStream } from './playback/resolver.js';

const logger = createChildLogger({ module: 'MusicFileService', logDomain: 'scans' });

export interface RemovedMusicFile {
	albumId: string;
	trackId: string | null;
	path: string | null;
}

export interface RemovedAlbumFiles {
	removed: number;
	failed: number;
}

/** Shortcuts stream from a catalog; there is no audio of the user's to hand back. */
export const isShortcut = (relativePath: string) => relativePath.toLowerCase().endsWith('.strm');

/** The album a released file came from, kept as its ready-made candidate. */
function releasedRow(albumId: string) {
	const row = db
		.select({ album: albums, artistName: artists.name })
		.from(albums)
		.innerJoin(artists, eq(albums.artistId, artists.id))
		.where(eq(albums.id, albumId))
		.get();
	if (!row?.album.path || !row.album.rootFolderId) {
		throw new ValidationError('The album has no folder to release files from');
	}
	return {
		albumPath: row.album.path,
		values: {
			rootFolderId: row.album.rootFolderId,
			mediaType: 'music',
			parsedTitle: row.album.title,
			parsedArtist: row.artistName,
			suggestedMatches: [
				{
					musicId: { kind: 'album' as const, id: albumId },
					title: row.album.title,
					artistName: row.artistName,
					confidence: 1
				}
			],
			reason: 'released',
			discoveredAt: new Date().toISOString()
		}
	};
}

function writeUnmatched(
	path: string,
	values: ReturnType<typeof releasedRow>['values'],
	size?: number
) {
	db.insert(unmatchedFiles)
		.values({ ...values, path, size })
		.onConflictDoUpdate({ target: unmatchedFiles.path, set: { ...values, size } })
		.run();
}

/** Drop the file rows and re-derive the `has_file` flags from what is left. */
function forgetFiles(albumId: string, files: Array<{ id: string; trackId: string | null }>) {
	for (const file of files) {
		db.delete(trackFiles).where(eq(trackFiles.id, file.id)).run();
	}
	for (const { trackId } of files) {
		if (!trackId) continue;
		const left = db
			.select({ id: trackFiles.id })
			.from(trackFiles)
			.where(eq(trackFiles.trackId, trackId))
			.get();
		db.update(tracks)
			.set({ hasFile: Boolean(left) })
			.where(eq(tracks.id, trackId))
			.run();
		invalidateTrackStream(trackId);
	}
	const left = db
		.select({ id: trackFiles.id })
		.from(trackFiles)
		.where(eq(trackFiles.albumId, albumId))
		.get();
	db.update(albums)
		.set({ hasFile: Boolean(left) })
		.where(eq(albums.id, albumId))
		.run();
}

/**
 * Deleting one audio file, the way a movie page deletes one file.
 *
 * Disk first, then the row, then the two cached flags that say whether the
 * track and the album still have anything on disk. A read-only root folder is
 * a hard stop, and a path outside the managed roots is never unlinked.
 */
export class MusicFileService {
	async removeFile(fileId: string): Promise<RemovedMusicFile | null> {
		const row = db
			.select({
				id: trackFiles.id,
				albumId: trackFiles.albumId,
				trackId: trackFiles.trackId,
				relativePath: trackFiles.relativePath,
				albumPath: albums.path,
				rootPath: rootFolders.path,
				readOnly: rootFolders.readOnly
			})
			.from(trackFiles)
			.innerJoin(albums, eq(trackFiles.albumId, albums.id))
			.leftJoin(rootFolders, eq(albums.rootFolderId, rootFolders.id))
			.where(eq(trackFiles.id, fileId))
			.get();

		if (!row) return null;
		if (row.readOnly) {
			throw new ValidationError('Cannot delete files from a read-only folder');
		}

		const fullPath = row.albumPath ? join(row.albumPath, row.relativePath) : null;

		let physicalDeleted = true;
		if (fullPath && (await isPathInsideManagedRoot(fullPath))) {
			try {
				const { recycleEnabled } = await getFileManagementSettings();
				await deletePhysicalFile(fullPath, recycleEnabled, row.rootPath ?? row.albumPath ?? '.');
			} catch (error) {
				physicalDeleted = false;
				logger.warn(
					{ fullPath, err: error instanceof Error ? error.message : String(error) },
					'[MusicFile] Could not delete file from disk'
				);
			}
		} else if (fullPath) {
			physicalDeleted = false;
			logger.warn({ fullPath }, '[MusicFile] Refusing to unlink a path outside managed roots');
		}

		if (!physicalDeleted) {
			// Keep the row: forgetting a file that is still on disk makes the
			// track unplayable with no record of why.
			throw new ValidationError('Could not remove the file from disk');
		}

		db.delete(trackFiles).where(eq(trackFiles.id, fileId)).run();

		if (row.trackId) {
			const remainingForTrack = db
				.select({ id: trackFiles.id })
				.from(trackFiles)
				.where(eq(trackFiles.trackId, row.trackId))
				.limit(1)
				.all();
			if (remainingForTrack.length === 0) {
				db.update(tracks).set({ hasFile: false }).where(eq(tracks.id, row.trackId)).run();
			}
		}

		const remainingForAlbum = db
			.select({ id: trackFiles.id })
			.from(trackFiles)
			.where(eq(trackFiles.albumId, row.albumId))
			.limit(1)
			.all();
		db.update(albums)
			.set({ hasFile: remainingForAlbum.length > 0 })
			.where(eq(albums.id, row.albumId))
			.run();

		if (fullPath) {
			getMediaBrowserNotifier().queueUpdate(fullPath, 'Deleted', 'delete');
		}

		logger.info({ fileId, albumId: row.albumId, fullPath }, '[MusicFile] File removed');

		return { albumId: row.albumId, trackId: row.trackId, path: fullPath };
	}

	/**
	 * Unmatch one file: it stays on disk, leaves the album and waits on the
	 * Unmatched page until it is matched there or a library scan relinks it.
	 */
	releaseFile(fileId: string): { albumId: string } | null {
		const file = db.select().from(trackFiles).where(eq(trackFiles.id, fileId)).get();
		if (!file) return null;
		if (isShortcut(file.relativePath)) {
			throw new ValidationError('Streaming shortcuts cannot be unmatched; delete them instead');
		}

		const { albumPath, values } = releasedRow(file.albumId);
		writeUnmatched(join(albumPath, file.relativePath), values, file.sizeBytes ?? undefined);
		forgetFiles(file.albumId, [file]);
		logger.info({ fileId, albumId: file.albumId }, '[MusicFile] File unmatched');
		return { albumId: file.albumId };
	}

	/** Unmatch an album's files, one entry per file so each can be matched again. */
	releaseAlbumFiles(albumId: string): { released: number } {
		const files = db
			.select()
			.from(trackFiles)
			.where(eq(trackFiles.albumId, albumId))
			.all()
			.filter((file) => !isShortcut(file.relativePath));
		if (files.length === 0) {
			throw new ValidationError('The album has no audio files to unmatch');
		}

		const { albumPath, values } = releasedRow(albumId);
		for (const file of files) {
			writeUnmatched(join(albumPath, file.relativePath), values, file.sizeBytes ?? undefined);
		}
		forgetFiles(albumId, files);
		logger.info({ albumId, files: files.length }, '[MusicFile] Album files unmatched');
		return { released: files.length };
	}

	/** Unmatch every album of an artist; albums with no audio of their own are left alone. */
	releaseArtistFiles(artistId: string): { released: number } {
		const rows = db
			.select({ albumId: trackFiles.albumId, relativePath: trackFiles.relativePath })
			.from(trackFiles)
			.innerJoin(albums, eq(trackFiles.albumId, albums.id))
			.where(eq(albums.artistId, artistId))
			.all();
		const albumIds = new Set(
			rows.filter((row) => !isShortcut(row.relativePath)).map((row) => row.albumId)
		);
		if (albumIds.size === 0) {
			throw new ValidationError('The artist has no audio files to unmatch');
		}

		let released = 0;
		for (const albumId of albumIds) {
			released += this.releaseAlbumFiles(albumId).released;
		}
		return { released };
	}

	/**
	 * Delete every file on disk for an album, keeping its library row - the
	 * "delete files from disk" half of the shared delete modal, done one file
	 * at a time so a read-only or already-missing file doesn't block the rest.
	 *
	 * A stream-backed album's `.strm` shortcuts are trackFiles rows too, so
	 * this is also how "delete files" clears a streaming match: once they're
	 * gone, `streamSource` is cleared alongside them so the album goes back to
	 * missing/monitored rather than claiming a stream it no longer has shortcuts for.
	 */
	async removeAlbumFiles(albumId: string): Promise<RemovedAlbumFiles> {
		const fileIds = db
			.select({ id: trackFiles.id })
			.from(trackFiles)
			.where(eq(trackFiles.albumId, albumId))
			.all()
			.map((row) => row.id);

		let removed = 0;
		let failed = 0;
		for (const fileId of fileIds) {
			try {
				const result = await this.removeFile(fileId);
				if (result) removed++;
				else failed++;
			} catch (error) {
				failed++;
				logger.warn(
					{ fileId, albumId, err: error instanceof Error ? error.message : String(error) },
					'[MusicFile] Could not remove one of the album files'
				);
			}
		}

		db.update(albums).set({ streamSource: null }).where(eq(albums.id, albumId)).run();

		return { removed, failed };
	}
}

export const musicFileService = new MusicFileService();
