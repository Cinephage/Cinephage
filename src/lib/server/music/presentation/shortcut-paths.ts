/**
 * Where each track's `.strm` shortcut lives, relative to the album folder.
 *
 * The indexed path is the truth: a rename moves the file and its row together,
 * so the writer, the missing-file check and the media server stamping all have
 * to ask here rather than rebuild a name from the track.
 */

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { and, eq, like } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { trackFiles } from '#lib/server/db/schema.js';

export function storedShortcutPaths(albumId: string, folder: string): Map<string, string> {
	const rows = db
		.select({ trackId: trackFiles.trackId, relativePath: trackFiles.relativePath })
		.from(trackFiles)
		.where(and(eq(trackFiles.albumId, albumId), like(trackFiles.relativePath, '%.strm')))
		.all();

	const paths = new Map<string, string>();
	for (const { trackId, relativePath } of rows) {
		if (!trackId) continue;
		// A stale row must not win over the one whose file is there.
		if (!paths.has(trackId) || existsSync(join(folder, relativePath))) {
			paths.set(trackId, relativePath);
		}
	}
	return paths;
}
