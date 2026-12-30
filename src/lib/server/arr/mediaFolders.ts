/**
 * Absolute library paths. Cinephage stores a title's folder relative to its
 * root folder and a file relative to that folder; Radarr/Sonarr report both
 * absolute, and clients match files on disk by them.
 */

import { eq, inArray } from 'drizzle-orm';
import { join } from 'node:path';
import { db } from '#lib/server/db/index.js';
import { rootFolders, series } from '#lib/server/db/schema.js';

/** Path of a file in a title's folder, as the importer builds it. */
export function absoluteFilePath(folder: string | undefined, relativePath: string): string {
	return join(folder ?? '', relativePath);
}

/** The absolute folder of each series, by series id. */
export async function loadSeriesFolders(seriesIds: string[]): Promise<Map<string, string>> {
	if (seriesIds.length === 0) return new Map();
	const rows = await db
		.select({ id: series.id, path: series.path, rootFolderPath: rootFolders.path })
		.from(series)
		.leftJoin(rootFolders, eq(series.rootFolderId, rootFolders.id))
		.where(inArray(series.id, seriesIds));
	return new Map(rows.map((row) => [row.id, join(row.rootFolderPath ?? '', row.path)]));
}
