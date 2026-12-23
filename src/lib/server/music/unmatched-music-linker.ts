/**
 * Links an unmatched music folder (Library Reconciliation) to an artist/album.
 *
 * Library Reconciliation's `MediaMatcherService` is built entirely around
 * TMDB title/year search and has no concept of a music identity - rather
 * than warping its internals, this is a small parallel module mirroring what
 * the manual-import wizard's execute step already does for music: resolve
 * the chosen match (creating the artist/album row first if it's a catalog
 * hit nobody has added yet), then hand off to `MusicImportService`, the same
 * engine both the wizard and the queue import use.
 */
import { eq } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { unmatchedFiles } from '#lib/server/db/schema.js';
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
	opts: { libraryId?: string | null; rootFolderId?: string | null } = {}
): Promise<AcceptMusicMatchResult> {
	const file = db
		.select({ path: unmatchedFiles.path, rootFolderId: unmatchedFiles.rootFolderId })
		.from(unmatchedFiles)
		.where(eq(unmatchedFiles.id, fileId))
		.get();
	if (!file) {
		throw new Error(`Unmatched file not found: ${fileId}`);
	}

	const resolved = await resolveMusicMatchId(musicId, {
		libraryId: opts.libraryId,
		rootFolderId: opts.rootFolderId ?? file.rootFolderId
	});

	if (resolved.kind === 'album') {
		const result = await musicImportService.importFolder(resolved.id, file.path);
		if (!result.albumPath) {
			throw new Error(result.reason || 'Album import did not produce a destination path');
		}
		await db.delete(unmatchedFiles).where(eq(unmatchedFiles.id, fileId));
		return {
			libraryId: result.albumId,
			importedPaths: [result.albumPath],
			importedCount: result.filesImported
		};
	}

	const result = await musicImportService.importFolderForArtist(resolved.id, file.path);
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
