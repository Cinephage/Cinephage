/**
 * The recycle bin: the `.trash` folder that `moveToRecycleBin` fills at the
 * top of each root folder.
 *
 * Files are dated by the time they entered the bin. A rename leaves the
 * modification time alone (it can be years old), but updates the inode change
 * time, so the later of the two is used. The modification time is not rewritten
 * on the way in: a hardlinked file shares it with the copy a torrent client is
 * still seeding.
 */

import { lstat, readdir, rmdir, unlink } from 'node:fs/promises';
import type { Dirent } from 'node:fs';
import { join } from 'node:path';
import { asc } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { rootFolders } from '#lib/server/db/schema.js';
import { createChildLogger } from '#lib/logging/index.js';

const logger = createChildLogger({ module: 'recycle-bin', logDomain: 'system' as const });

export const RECYCLE_BIN_FOLDER = '.trash';

const DAY_MS = 24 * 60 * 60 * 1000;

export interface RecycleBinUsage {
	files: number;
	bytes: number;
}

export interface RecycleBinPurgeResult extends RecycleBinUsage {
	errors: number;
}

interface PurgeOptions {
	/** Only delete what entered the bin more than this many days ago; null = everything. */
	olderThanDays: number | null;
	now?: Date;
	/** Called between files so a cancelled task stops quickly. */
	checkCancelled?: () => void;
}

async function listDirectory(path: string): Promise<Dirent[]> {
	try {
		return await readdir(path, { withFileTypes: true });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
		throw error;
	}
}

/** Visit every file below `dir`, without ever following a symbolic link. */
async function* walkFiles(dir: string): AsyncGenerator<string> {
	for (const entry of await listDirectory(dir)) {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) yield* walkFiles(path);
		else yield path;
	}
}

/** Remove the empty folders below `dir`, deepest first; `dir` itself stays. */
async function removeEmptyFolders(dir: string): Promise<void> {
	for (const entry of await listDirectory(dir)) {
		if (!entry.isDirectory()) continue;
		const path = join(dir, entry.name);
		await removeEmptyFolders(path);
		// Fails when something is left inside, which is the point.
		await rmdir(path).catch(() => undefined);
	}
}

async function writableRootFolders(): Promise<Array<{ path: string }>> {
	const folders = await db
		.select({ path: rootFolders.path, readOnly: rootFolders.readOnly })
		.from(rootFolders)
		.orderBy(asc(rootFolders.path));
	return folders.filter((folder) => !folder.readOnly);
}

/** What the bins of one root folder hold. */
export async function measureRecycleBin(rootPath: string): Promise<RecycleBinUsage> {
	const usage: RecycleBinUsage = { files: 0, bytes: 0 };
	for await (const path of walkFiles(join(rootPath, RECYCLE_BIN_FOLDER))) {
		const stats = await lstat(path).catch(() => null);
		if (!stats) continue;
		usage.files++;
		usage.bytes += stats.size;
	}
	return usage;
}

/** Delete old files from the bin of one root folder, then the folders they leave empty. */
export async function purgeRecycleBin(
	rootPath: string,
	{ olderThanDays, now = new Date(), checkCancelled }: PurgeOptions
): Promise<RecycleBinPurgeResult> {
	const binPath = join(rootPath, RECYCLE_BIN_FOLDER);
	const cutoff = olderThanDays === null ? Infinity : now.getTime() - olderThanDays * DAY_MS;
	const result: RecycleBinPurgeResult = { files: 0, bytes: 0, errors: 0 };

	for await (const path of walkFiles(binPath)) {
		checkCancelled?.();
		try {
			const stats = await lstat(path);
			if (Math.max(stats.mtimeMs, stats.ctimeMs) > cutoff) continue;
			await unlink(path);
			result.files++;
			result.bytes += stats.size;
		} catch (error) {
			result.errors++;
			logger.warn({ err: error, path }, '[RecycleBin] Could not delete a file from the bin');
		}
	}

	if (result.files > 0) await removeEmptyFolders(binPath);
	return result;
}

/** Usage summed over every writable root folder. An unreachable root counts as empty. */
export async function getRecycleBinUsage(): Promise<RecycleBinUsage> {
	const total: RecycleBinUsage = { files: 0, bytes: 0 };
	for (const { path } of await writableRootFolders()) {
		try {
			const usage = await measureRecycleBin(path);
			total.files += usage.files;
			total.bytes += usage.bytes;
		} catch (error) {
			logger.warn({ err: error, path }, '[RecycleBin] Could not read the bin of a root folder');
		}
	}
	return total;
}

/** Purge the bin of every writable root folder. */
export async function purgeAllRecycleBins(options: PurgeOptions): Promise<RecycleBinPurgeResult> {
	const total: RecycleBinPurgeResult = { files: 0, bytes: 0, errors: 0 };
	for (const { path } of await writableRootFolders()) {
		options.checkCancelled?.();
		try {
			const result = await purgeRecycleBin(path, options);
			total.files += result.files;
			total.bytes += result.bytes;
			total.errors += result.errors;
		} catch (error) {
			// A cancelled task has to stop; an unreachable root must not stop the others.
			options.checkCancelled?.();
			total.errors++;
			logger.warn({ err: error, path }, '[RecycleBin] Could not purge the bin of a root folder');
		}
	}
	if (total.files > 0) {
		logger.info(
			{ files: total.files, bytes: total.bytes, errors: total.errors },
			'[RecycleBin] Deleted files from the recycle bin'
		);
	}
	return total;
}
