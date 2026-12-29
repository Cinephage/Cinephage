/**
 * Where an album torrent is saved on the download client.
 */

import path from 'node:path';

/**
 * The music category's folder in the client's download root, or the root itself
 * for a client that has no category. Undefined leaves the folder to the client.
 */
export function albumSavePath(
	remotePath: string | null | undefined,
	category: string
): string | undefined {
	const trimmed = remotePath?.replace(/\/+$/, '');
	if (category) return trimmed ? `${trimmed}/${category}` : undefined;
	if (!remotePath) return undefined;
	// A root keeps its separator: without it "/" is empty and "D:/" names the
	// current folder of the drive. path.win32 reads POSIX roots as well.
	const { root } = path.win32.parse(remotePath);
	return trimmed!.length < root.length ? root : trimmed;
}
