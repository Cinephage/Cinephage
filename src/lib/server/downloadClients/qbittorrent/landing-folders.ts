/**
 * Where qBittorrent will save what Cinephage sends it, and whether Cinephage can
 * find that folder. A film or a series is sent with a category and no folder, so
 * qBittorrent's own settings decide. An album is sent with a folder when the
 * client has a path mapping.
 */

import { stat } from 'node:fs/promises';
import { dirname, isAbsolute, posix, win32 } from 'node:path';
import type { UnreachableFolder } from '#lib/types/downloadClient.js';
import { albumSavePath } from '#lib/server/music/save-path.js';
import type { DownloadClientConfig } from '../core/interfaces.js';
import { mapClientPathToLocalWithResult } from '../monitoring/PathMapping.js';

export interface SaveSettings {
	defaultPath: string;
	/** Whether new torrents are under automatic torrent management. */
	autoManaged: boolean;
	/** Each category with its own folder, '' when it has none. */
	categories: Record<string, string>;
}

function inside(folder: string, child: string): string {
	return `${folder.replace(/[\\/]+$/, '')}/${child}`;
}

/** The folder a category has of its own, or null. A relative one starts at the default folder. */
function ownFolder(category: string, settings: SaveSettings): string | null {
	const path = settings.categories[category];
	if (!path) return null;
	return posix.isAbsolute(path) || win32.isAbsolute(path)
		? path
		: inside(settings.defaultPath, path);
}

/** Null when the answer depends on the folder of a parent category. */
export function landingFolder(category: string, settings: SaveSettings): string | null {
	// Without automatic management a category is only a label.
	if (!settings.autoManaged || !category) return settings.defaultPath;
	const own = ownFolder(category, settings);
	if (own) return own;
	return category.includes('/') ? null : inside(settings.defaultPath, category);
}

async function isFolder(path: string): Promise<boolean> {
	try {
		return (await stat(path)).isDirectory();
	} catch {
		return false;
	}
}

async function isReachable(
	folder: string,
	mapping: NonNullable<DownloadClientConfig['mediaFolders']>
): Promise<boolean> {
	const local = mapClientPathToLocalWithResult(folder, {
		completeLocalPath: mapping.localPath,
		completeRemotePath: mapping.remotePath
	});
	// A path of another system, such as D:\Downloads seen from Linux.
	if (!isAbsolute(local.path)) return false;
	if (await isFolder(local.path)) return true;
	// A guessed path that is not there is a wrong guess.
	if (mapping.localPath && !local.exact) return false;
	// qBittorrent creates the folder of a category with its first download. The
	// root of the disk always exists, so it proves nothing.
	const parent = dirname(local.path);
	return parent !== dirname(parent) && (await isFolder(parent));
}

export async function findUnreachableFolders(
	mediaFolders: NonNullable<DownloadClientConfig['mediaFolders']>,
	settings: SaveSettings
): Promise<UnreachableFolder[]> {
	const unreachable: UnreachableFolder[] = [];
	for (const media of ['movie', 'tv', 'music'] as const) {
		const category = mediaFolders.categories[media]?.trim();
		if (category === undefined) continue;
		const imposed =
			media === 'music' ? albumSavePath(mediaFolders.remotePath, category) : undefined;
		const path = imposed ?? landingFolder(category, settings);
		if (!path || (await isReachable(path, mediaFolders))) continue;
		const own = ownFolder(category, settings);
		unreachable.push({
			media,
			path,
			...(own &&
				!imposed &&
				!settings.autoManaged && { ignoredCategory: { name: category, path: own } })
		});
	}
	return unreachable;
}
