/**
 * Links an unmatched music folder (Library Reconciliation) to an artist/album.
 *
 * Library Reconciliation's `MediaMatcherService` is built entirely around
 * TMDB title/year search and has no concept of a music identity - rather
 * than warping its internals, this is a small parallel module: resolve the
 * chosen match (creating the artist/album row first if it's a catalog hit
 * nobody has added yet), then adopt the folder where it is. The files are
 * already in the library root, so copying them would duplicate them.
 */
import { stat } from 'node:fs/promises';
import { eq } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { albums, unmatchedFiles } from '#lib/server/db/schema.js';
import { getLibraryEntityService } from '#lib/server/library/LibraryEntityService.js';
import { isDuplicateAdoption } from './MusicDiskScan.js';
import { resolveMusicMatchId } from './library-match.js';
import { musicImportService } from './MusicImportService.js';
import type { MusicMatchId } from '#lib/components/library/import/types.js';

export interface AcceptMusicMatchResult {
	libraryId: string;
	importedPaths: string[];
	importedCount: number;
}

export async function acceptMusicMatch(
	fileId: string,
	musicId: MusicMatchId,
	opts: {
		libraryId?: string | null;
		rootFolderId?: string | null;
		/** The track the user picked for a single file; unset matches by tags. */
		track?: { discNumber: number; trackNumber: number };
		/** Whether a file may be moved into the album's folder; defaults to yes. */
		allowMove?: boolean;
	} = {}
): Promise<AcceptMusicMatchResult> {
	const file = db
		.select({ path: unmatchedFiles.path, rootFolderId: unmatchedFiles.rootFolderId })
		.from(unmatchedFiles)
		.where(eq(unmatchedFiles.id, fileId))
		.get();
	if (!file) {
		throw new Error(`Unmatched file not found: ${fileId}`);
	}

	const rootFolderId = opts.rootFolderId ?? file.rootFolderId;
	// A new catalog album belongs to the library that owns this root, not
	// whichever music library happens to be the default.
	const libraryId =
		opts.libraryId ??
		(rootFolderId
			? (await getLibraryEntityService().resolveOwningLibraryForRootFolder(rootFolderId, 'music'))
					.id
			: null);
	const resolved = await resolveMusicMatchId(musicId, { libraryId, rootFolderId });

	// A single unmatched track is a file row rather than a folder row.
	if ((await stat(file.path).catch(() => null))?.isFile()) {
		if (resolved.kind !== 'album') throw new Error('Choose an album for a single file');
		const result = await musicImportService.adoptFile(resolved.id, file.path, {
			rootFolderId,
			track: opts.track,
			allowMove: opts.allowMove ?? true
		});
		return {
			libraryId: result.albumId,
			importedPaths: [file.path],
			importedCount: result.filesImported
		};
	}

	if (resolved.kind === 'album') {
		const existing = db
			.select({ path: albums.path, hasFile: albums.hasFile })
			.from(albums)
			.where(eq(albums.id, resolved.id))
			.get();
		if (isDuplicateAdoption(false, existing, file.path)) {
			throw new Error(`This album is already in the library at ${existing?.path}`);
		}

		const result = await musicImportService.adoptFolder(resolved.id, file.path, { rootFolderId });
		await db.delete(unmatchedFiles).where(eq(unmatchedFiles.id, fileId));
		return {
			libraryId: result.albumId,
			importedPaths: [file.path],
			importedCount: result.filesImported
		};
	}

	const result = await musicImportService.importFolderForArtist(resolved.id, file.path, {
		adoptInto: { rootFolderId }
	});
	if (result.importedAlbums.length === 0) {
		throw new Error(
			result.skippedFolders.length > 0
				? `No albums under this folder matched an existing album for this artist (${result.skippedFolders.length} subfolder(s) skipped)`
				: 'No albums found under this folder'
		);
	}
	await db.delete(unmatchedFiles).where(eq(unmatchedFiles.id, fileId));
	const importedPaths = result.importedAlbums
		.map((album) => album.albumPath)
		.filter((albumPath): albumPath is string => Boolean(albumPath));
	return {
		libraryId: result.artistId,
		importedPaths,
		importedCount: result.importedAlbums.reduce((total, album) => total + album.filesImported, 0)
	};
}
