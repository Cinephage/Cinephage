/**
 * On-disk confirmation of a library file row.
 *
 * The content-identity guard (issue #598) decides on database rows alone
 * that a download is already in the library, and the import then skips the
 * transfer. A row can outlive its file: deleted outside the app, replaced by
 * something else, on a share that is not mounted. The import asks here before
 * it trusts the row.
 */

import { stat } from 'node:fs/promises';
import { isMissingFileError } from './FileTransfer.js';

export type LibraryFileProblem =
	'missing' | 'not a regular file' | 'size differs' | 'no recorded size' | 'check failed';

/**
 * Whether the place of a library row is taken: there is a file at `path` that
 * holds something, whatever its size. For a decision that keeps what the
 * library has, where libraryFileProblem() asks whether a row still describes
 * this very content. A check that fails cannot tell, and then the place counts
 * as taken.
 */
export async function libraryFileIsThere(path: string): Promise<boolean> {
	try {
		const stats = await stat(path);
		return stats.isFile() && stats.size > 0;
	} catch (error) {
		return !isMissingFileError(error);
	}
}

/**
 * Why the file a library row describes cannot be confirmed, or `null` when
 * `path` is a regular file of exactly `recordedSize` bytes.
 *
 * Links are followed, as they are when an import records the size: a
 * symlinked library entry is confirmed through its target, a dangling one is
 * missing. A row without a recorded size cannot be confirmed. Nothing is
 * thrown: an error of the check itself is one more reason not to trust the
 * row.
 */
export async function libraryFileProblem(
	path: string,
	recordedSize: number | null | undefined
): Promise<LibraryFileProblem | null> {
	if (recordedSize == null) return 'no recorded size';
	try {
		const stats = await stat(path);
		if (!stats.isFile()) return 'not a regular file';
		return stats.size === recordedSize ? null : 'size differs';
	} catch (error) {
		const code = (error as NodeJS.ErrnoException | null)?.code;
		return code === 'ENOENT' || code === 'ENOTDIR' ? 'missing' : 'check failed';
	}
}
