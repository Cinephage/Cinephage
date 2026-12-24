import { cp, rename, rm, stat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { assertNoSymlinkEscape, resolvePathWithinRoot } from './delete-helpers.js';
import { ensureMediaDirectory } from './mkdir-helpers.js';

export type DirectoryMoveMode = 'noop' | 'rename' | 'copy-delete';

export interface DirectoryMoveResult {
	sourcePath: string;
	destPath: string;
	mode: DirectoryMoveMode;
}

async function pathExists(path: string): Promise<boolean> {
	try {
		await stat(path);
		return true;
	} catch (error) {
		const err = error as NodeJS.ErrnoException;
		if (err.code === 'ENOENT') return false;
		throw error;
	}
}

/** Where a copy grows until it is whole: beside its destination, under a hidden name. */
export function unfinishedCopyPath(destPath: string): string {
	return join(dirname(destPath), `.${basename(destPath)}.cinephage-moving`);
}

/** Where the source of a finished copy goes while it is deleted: scans skip hidden names. */
export function movedSourcePath(sourcePath: string): string {
	return join(dirname(sourcePath), `.${basename(sourcePath)}.cinephage-moved`);
}

async function removeHidden(
	rootPath: string,
	relativePath: string,
	hiddenPathOf: (path: string) => string
): Promise<boolean> {
	const path = hiddenPathOf(resolvePathWithinRoot(rootPath, relativePath));
	await assertNoSymlinkEscape(rootPath, dirname(path));
	if (!(await pathExists(path))) return false;
	await rm(path, { recursive: true, force: true });
	return true;
}

/**
 * Remove what an interrupted move had copied so far. The source is untouched
 * until the copy is whole, so nothing is lost.
 */
export function removeUnfinishedCopy(destRootPath: string, relativePath: string): Promise<boolean> {
	return removeHidden(destRootPath, relativePath, unfinishedCopyPath);
}

/** Remove the rest of a source whose deletion was interrupted: its copy is whole. */
export function removeMovedSourceRest(
	sourceRootPath: string,
	relativePath: string
): Promise<boolean> {
	return removeHidden(sourceRootPath, relativePath, movedSourcePath);
}

/**
 * Delete the source of a finished copy, once the library points to the copy. It
 * leaves its name at once: half deleted under it, a scan would take what is
 * left for media.
 */
export async function removeMovedSource(
	sourceRootPath: string,
	relativePath: string
): Promise<void> {
	const sourcePath = resolvePathWithinRoot(sourceRootPath, relativePath);
	await assertNoSymlinkEscape(sourceRootPath, sourcePath);
	await removeMovedSourceRest(sourceRootPath, relativePath);
	const hiddenPath = movedSourcePath(sourcePath);
	await rename(sourcePath, hiddenPath);
	await rm(hiddenPath, { recursive: true, force: true });
}

/**
 * Move a media-relative directory from one root folder to another safely.
 * - Uses atomic rename when possible.
 * - Falls back to a copy for cross-device moves (EXDEV). The copy takes the
 *   destination's name only once it is whole: a full disk or a restart half-way
 *   would otherwise leave a broken folder there that refuses every later try.
 *   The source is still there then (mode `copy-delete`): call `removeMovedSource`
 *   once the library knows the new place.
 */
export async function moveDirectoryWithinRoots(
	sourceRootPath: string,
	relativePath: string,
	destRootPath: string
): Promise<DirectoryMoveResult> {
	const sourcePath = resolvePathWithinRoot(sourceRootPath, relativePath);
	const destPath = resolvePathWithinRoot(destRootPath, relativePath);

	// The string checks above cannot see through a symlinked path component:
	// a DB path of `link/sub` with `link` pointing outside its root passes
	// containment, and rename/cp+rm would then move (and delete) real content
	// outside the managed roots. Canonicalise the existing parents first.
	await assertNoSymlinkEscape(sourceRootPath, sourcePath);
	await assertNoSymlinkEscape(destRootPath, dirname(destPath));

	if (sourcePath === destPath) {
		return { sourcePath, destPath, mode: 'noop' };
	}

	const destExists = await pathExists(destPath);
	if (!(await pathExists(sourcePath))) {
		// Moved already, by a run that was cut before it could say so or by hand.
		if (destExists) return { sourcePath, destPath, mode: 'noop' };
		throw new Error(`Source path does not exist: ${sourcePath}`);
	}

	if (destExists) {
		throw new Error(`Destination path already exists: ${destPath}`);
	}

	await ensureMediaDirectory(dirname(destPath));

	try {
		await rename(sourcePath, destPath);
		return { sourcePath, destPath, mode: 'rename' };
	} catch (error) {
		const err = error as NodeJS.ErrnoException;
		if (err.code !== 'EXDEV') {
			throw error;
		}

		const copyPath = unfinishedCopyPath(destPath);
		await rm(copyPath, { recursive: true, force: true });
		try {
			await cp(sourcePath, copyPath, {
				recursive: true,
				force: false,
				errorOnExist: true,
				preserveTimestamps: true
			});
			await rename(copyPath, destPath);
		} catch (copyError) {
			await rm(copyPath, { recursive: true, force: true }).catch(() => {});
			throw copyError;
		}
		return { sourcePath, destPath, mode: 'copy-delete' };
	}
}
