/**
 * Recognise a download that holds archives instead of video.
 *
 * Scene releases are often packed as a RAR set (`.rar` + `.r00`…, or
 * `.part01.rar`…). Cinephage does not extract archives, so such a download can
 * never be imported as-is. Without this check the import only reported "no
 * video files" and the row bounced between failed and seeding until the retry
 * budget ran out, leaving the user a bare "Import failed after N attempts".
 */

import { readdir, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';

/** User-facing reason stored on the queue row and the history record. */
export const ARCHIVE_ONLY_IMPORT_ERROR =
	'The release only contains archives (RAR/ZIP/7z), which Cinephage does not extract. ' +
	'Grab another release, or extract it and use Manual Import.';

/** `.rar`, `.zip`, `.7z`, RAR volumes `.r00`-`.r999`, and split parts `.001`. */
const ARCHIVE_EXTENSION = /\.(?:rar|zip|7z|r\d{2,3}|\d{3})$/i;

/** Bound the walk so a huge or deeply nested folder cannot stall an import. */
const MAX_ENTRIES = 2000;
const MAX_DEPTH = 3;

export function isArchiveFileName(name: string): boolean {
	return ARCHIVE_EXTENSION.test(name);
}

/**
 * Whether the download at `path` contains at least one archive file.
 *
 * Callers ask this only once they know there is no importable video, so "has
 * an archive" here means "archives are all there is to import". Unreadable
 * paths answer false: never blame archives on a guess.
 */
export async function containsArchives(path: string): Promise<boolean> {
	try {
		const stats = await stat(path);
		if (stats.isFile()) return isArchiveFileName(basename(path));
		if (!stats.isDirectory()) return false;
		return await directoryContainsArchives(path, 0, { left: MAX_ENTRIES });
	} catch {
		return false;
	}
}

async function directoryContainsArchives(
	dir: string,
	depth: number,
	budget: { left: number }
): Promise<boolean> {
	let entries;
	try {
		entries = await readdir(dir, { withFileTypes: true });
	} catch {
		return false;
	}

	const subdirectories: string[] = [];
	for (const entry of entries) {
		if (budget.left-- <= 0) return false;
		if (entry.isFile() && isArchiveFileName(entry.name)) return true;
		if (entry.isDirectory()) subdirectories.push(join(dir, entry.name));
	}

	if (depth >= MAX_DEPTH) return false;
	for (const subdirectory of subdirectories) {
		if (await directoryContainsArchives(subdirectory, depth + 1, budget)) return true;
	}
	return false;
}
