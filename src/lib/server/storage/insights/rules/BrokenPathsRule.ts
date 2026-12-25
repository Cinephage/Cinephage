import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import {
	episodeFiles,
	movieFiles,
	movies,
	rootFolders,
	series,
	storageItems
} from '#lib/server/db/schema.js';
import { loadLocalAlbums } from '../../music-storage.js';
import type { StorageInsightRule, RuleContext, InsightFinding } from '../types.js';
import { pathExists } from '../path-exists.js';

/**
 * Verifies that file paths referenced by storage_items still exist on disk.
 * Builds full paths by joining storage_items -> movie_files/episode_files ->
 * movies/series -> root_folders.
 */
export class BrokenPathsRule implements StorageInsightRule {
	readonly type = 'broken-paths' as const;

	async evaluate(ctx: RuleContext): Promise<InsightFinding[]> {
		// Build a root folder path lookup
		const folders = ctx.db.select().from(rootFolders).all();
		const folderPathById = new Map(folders.map((f) => [f.id, f.path]));

		// Load movie-file-backed storage items with full path resolution
		const movieBacked = ctx.db
			.select({
				storageId: storageItems.id,
				title: storageItems.title,
				tmdbId: storageItems.tmdbId,
				rootFolderId: storageItems.rootFolderId,
				relativePath: movieFiles.relativePath,
				moviePath: movies.path
			})
			.from(storageItems)
			.innerJoin(movieFiles, sql`${storageItems.movieFileId} = ${movieFiles.id}`)
			.innerJoin(movies, sql`${movieFiles.movieId} = ${movies.id}`)
			.all();

		// Load episode-file-backed storage items
		const episodeBacked = ctx.db
			.select({
				storageId: storageItems.id,
				title: storageItems.title,
				tmdbId: storageItems.tmdbId,
				rootFolderId: storageItems.rootFolderId,
				relativePath: episodeFiles.relativePath,
				seriesPath: series.path
			})
			.from(storageItems)
			.innerJoin(episodeFiles, sql`${storageItems.episodeFileId} = ${episodeFiles.id}`)
			.innerJoin(series, sql`${episodeFiles.seriesId} = ${series.id}`)
			.all();

		const broken: Array<{
			storageId: string;
			title: string;
			tmdbId: number | null;
			itemType: 'movie' | 'episode';
			fullPath: string;
		}> = [];

		// Check one path at a time to limit filesystem load on large libraries.
		for (const row of movieBacked) {
			const rootPath = row.rootFolderId ? folderPathById.get(row.rootFolderId) : null;
			if (rootPath) {
				const fullPath = join(rootPath, row.moviePath ?? '', row.relativePath ?? '');
				if (!(await pathExists(fullPath))) {
					broken.push({
						storageId: row.storageId,
						title: row.title,
						tmdbId: row.tmdbId,
						itemType: 'movie',
						fullPath
					});
				}
			}
		}

		for (const row of episodeBacked) {
			const rootPath = row.rootFolderId ? folderPathById.get(row.rootFolderId) : null;
			if (rootPath) {
				const fullPath = join(rootPath, row.seriesPath ?? '', row.relativePath ?? '');
				if (!(await pathExists(fullPath))) {
					broken.push({
						storageId: row.storageId,
						title: row.title,
						tmdbId: row.tmdbId,
						itemType: 'episode',
						fullPath
					});
				}
			}
		}

		const brokenAlbums: Array<{ albumId: string; title: string; missing: number }> = [];
		for (const album of loadLocalAlbums(ctx.db)) {
			if (!album.path) continue;
			let missing = 0;
			for (const file of album.files) {
				if (!(await pathExists(join(album.path, file.relativePath)))) missing++;
			}
			if (missing > 0) {
				brokenAlbums.push({
					albumId: album.id,
					title: `${album.artistName} - ${album.title}`,
					missing
				});
			}
		}

		const total = broken.length + brokenAlbums.length;
		if (total === 0) return [];

		return [
			{
				type: this.type,
				severity: 'critical',
				scope: 'global',
				title: `Broken file paths`,
				summary: `${total} item${total === 1 ? ' has' : 's have'} files that no longer exist on disk. The DB record is stale - run a scan to clean up.`,
				details: {
					items: broken.map((b) => ({
						storageId: b.storageId,
						title: b.title,
						tmdbId: b.tmdbId,
						itemType: b.itemType
					})),
					albums: brokenAlbums
				},
				itemCount: total
			}
		];
	}
}
