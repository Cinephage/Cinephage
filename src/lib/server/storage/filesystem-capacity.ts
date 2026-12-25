import { stat } from 'node:fs/promises';

/**
 * Filesystem capacity across root folders, counting each filesystem once.
 *
 * Root folders often share a volume (two shares on one Unraid array, Movies
 * and TV side by side on one disk). statfs() reports the whole volume for
 * every folder on it, so summing per folder counts the same disk repeatedly.
 */

export type CapacityFolder = {
	id: string;
	path: string;
	totalSpaceBytes?: number | null;
	freeSpaceBytes?: number | null;
};

export type FilesystemCapacity = {
	/** Sum of each distinct filesystem's size. */
	totalBytes: number;
	/** Sum of each distinct filesystem's free space. */
	freeBytes: number;
	/** totalBytes - freeBytes: everything stored on those filesystems. */
	usedBytes: number;
	filesystemCount: number;
};

/**
 * A key identifying the filesystem a path lives on: its device id when stat()
 * works, otherwise null (the caller falls back to the size/free pair).
 */
export async function resolveFilesystemId(path: string): Promise<string | null> {
	try {
		const stats = await stat(path);
		return `dev:${stats.dev}`;
	} catch {
		return null;
	}
}

/**
 * Map each folder to a filesystem key. Folders with a device id group by it;
 * the rest group by their (total, free) pair, which two separate volumes are
 * very unlikely to share at the same instant.
 */
export function filesystemKey(folder: CapacityFolder, deviceId: string | null): string | null {
	const total = Number(folder.totalSpaceBytes ?? 0);
	if (!(total > 0)) return null;
	if (deviceId) return deviceId;
	return `space:${total}:${Number(folder.freeSpaceBytes ?? 0)}`;
}

export function summarizeFilesystemCapacity(
	folders: Array<CapacityFolder & { filesystemId: string | null }>
): FilesystemCapacity {
	const seen = new Map<string, { total: number; free: number }>();
	for (const folder of folders) {
		if (!folder.filesystemId || seen.has(folder.filesystemId)) continue;
		seen.set(folder.filesystemId, {
			total: Number(folder.totalSpaceBytes ?? 0),
			free: Number(folder.freeSpaceBytes ?? 0)
		});
	}

	let totalBytes = 0;
	let freeBytes = 0;
	for (const { total, free } of seen.values()) {
		totalBytes += total;
		freeBytes += Math.min(free, total);
	}

	return {
		totalBytes,
		freeBytes,
		usedBytes: Math.max(0, totalBytes - freeBytes),
		filesystemCount: seen.size
	};
}
