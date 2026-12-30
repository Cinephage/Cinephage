/**
 * Removing the folder of a finished usenet album download.
 *
 * The music importer copies, so without this every album stays on disk twice.
 * The video importer deletes the source under the same conditions (usenet,
 * import mode "move"). An album needs more care, because the importer takes the
 * audio files it recognises and nothing else. Every audio file is verified to be
 * in the library first. The types listed below are deleted without being copied.
 * Anything else keeps the folder.
 */

import { createHash } from 'node:crypto';
import { createReadStream, promises as fs } from 'node:fs';
import path from 'node:path';
import { and, eq, ne, notInArray } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { downloadClients, downloadQueue, rootFolders } from '#lib/server/db/schema.js';
import { getDownloadClientManager } from '#lib/server/downloadClients/DownloadClientManager.js';
import {
	canonicalizeRootFolderPath,
	findOverlappingRootFolder
} from '#lib/server/filesystem/root-folder-overlap.js';
import { getFileManagementSettings } from '#lib/server/settings/file-management.js';
import { createChildLogger } from '#lib/logging/index.js';

const logger = createChildLogger({ module: 'MusicUsenetSource', logDomain: 'imports' });

/** An audio file of the download and the library file that now holds it. */
export interface ImportedCopy {
	source: string;
	target: string;
	/** The library file was there before this import, so its content is unproven. */
	existed: boolean;
}

/** Goes with the folder when it lies beside the music, like a front cover. */
const IMAGES = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp']);

/**
 * Goes with the folder. A list of what may go, not of what must stay: a cue
 * sheet is the only track list a one-file rip has, and an archive or an unknown
 * format may be music that was not copied.
 */
export const BY_PRODUCTS = new Set([
	'.nfo',
	'.txt',
	'.log',
	'.sfv',
	'.md5',
	'.m3u',
	'.m3u8',
	'.nzb',
	'.par2',
	'.srr',
	'.url'
]);

/** Same limit as the video importer: a shorter path looks like a base folder. */
const MIN_PATH_DEPTH = 4;

/**
 * Delete the folder of an imported usenet download, if nothing in it is missing
 * from the library. Never throws: the album is imported either way.
 */
export async function removeUsenetSource(
	queueItem: Pick<
		typeof downloadQueue.$inferSelect,
		'id' | 'title' | 'status' | 'protocol' | 'outputPath' | 'downloadClientId'
	>,
	folder: string,
	copies: ImportedCopy[]
): Promise<void> {
	if (queueItem.protocol !== 'usenet') return;

	try {
		// Only the folder the queue row itself names is known to be the job's own.
		if (!queueItem.outputPath || path.resolve(queueItem.outputPath) !== folder) return;
		// "Copy" promises to keep the original files, "symlink" needs them.
		if ((await getFileManagementSettings()).importMode !== 'move') return;
		// Not every import starts from a row in the state "completed": the monitor
		// also hands over a job that is paused at 100 %, and the reports page one
		// that SABnzbd finished where this host cannot see it.
		if (queueItem.status !== 'completed') {
			return keep(folder, `the download was "${queueItem.status}" when the import began`);
		}

		const job = jobFolderOf(folder, queueItem.title);
		if (!job) return keep(folder, 'its name does not show that it belongs to this download');
		const notOwn = await whyNotOwnFolder(queueItem.id, folder);
		if (notOwn) return keep(folder, notOwn);
		if (await isNeededByClient(queueItem.downloadClientId)) {
			return keep(folder, 'the client could no longer report the job as finished');
		}
		const { files, directories } = await listContents(folder);
		const notImported = await whyNotFullyImported(folder, files, copies);
		if (notImported) return keep(folder, notImported);

		// One by one, not a recursive delete: a file that turned up after the
		// check survives, because its folder is then not empty.
		for (const { file } of files) await fs.unlink(file);
		for (const directory of directories) await fs.rmdir(directory);
		if (job !== folder && !(await whyNotOwnFolder(queueItem.id, job))) {
			if ((await fs.readdir(job)).length === 0) await fs.rmdir(job);
		}
		logger.info({ folder }, '[MusicImport] Deleted the usenet source after import');
	} catch (error) {
		logger.warn(
			{ folder, err: error instanceof Error ? error.message : String(error) },
			'[MusicImport] Could not delete the usenet source'
		);
	}
}

function keep(folder: string, reason: string): void {
	logger.warn({ folder, reason }, '[MusicImport] Keeping the usenet source after import');
}

/**
 * The folder the client made for this job, or null when that is not certain.
 *
 * Both usenet clients name it after the job, and the job has the title of the
 * queue row. SABnzbd reports the inner folder when a job holds only one, so the
 * parent may carry the name instead. A client set up without job folders reports
 * the folder that all of its downloads share, and nothing else tells the two apart.
 */
export function jobFolderOf(folder: string, title: string): string | null {
	const isNamedAfterJob = (candidate: string) => {
		const name = path.basename(candidate);
		const job = comparableName(title);
		// SABnzbd appends ".1" when a folder of that name is already there.
		const original = name.replace(/\.[1-9]\d?$/, '');
		return job !== '' && (comparableName(name) === job || comparableName(original) === job);
	};
	return [folder, path.dirname(folder)].find(isNamedAfterJob) ?? null;
}

/**
 * A job name without what the clients may change in it: characters a filesystem
 * can reject become "_", spaces, dots and underscores can be swapped by a
 * setting, and both ends are trimmed. Case and everything else must match.
 */
function comparableName(name: string): string {
	return name
		.normalize('NFC')
		.replace(/[\s._\\/<>?*|":]+/g, ' ')
		.trim();
}

export interface FolderContents {
	files: Array<{ file: string; isRegular: boolean }>;
	directories: string[];
}

/** Everything under a folder, links not followed; directories deepest first. */
export async function listContents(folder: string): Promise<FolderContents> {
	const entries = (await fs.readdir(folder, { recursive: true, withFileTypes: true })).map(
		(entry) => ({ file: path.join(entry.parentPath, entry.name), entry })
	);
	return {
		files: entries
			.filter(({ entry }) => !entry.isDirectory())
			.map(({ file, entry }) => ({ file, isRegular: entry.isFile() })),
		directories: [
			folder,
			...entries.filter(({ entry }) => entry.isDirectory()).map(({ file }) => file)
		].sort((a, b) => b.length - a.length)
	};
}

/** Why the folder is not, or may not be, this one download's own folder. */
async function whyNotOwnFolder(queueId: string, folder: string): Promise<string | null> {
	const own = await canonicalizeRootFolderPath(folder);
	if ([folder, own].some((it) => it.split(path.sep).filter(Boolean).length < MIN_PATH_DEPTH)) {
		return 'the path looks like a base directory';
	}
	if (!(await fs.lstat(folder)).isDirectory()) return 'the path is a link';
	return whyShared(queueId, folder);
}

/**
 * Why a path is, or may be, in use by the library or by other downloads. The
 * folder of an album is compared with the music category only. The video importer
 * compares with every category, and the folders below as well when it cannot tell
 * whose folder it is. It also gives the title of its download, so that an earlier
 * attempt at the same release is not taken for another download.
 */
export async function whyShared(
	queueId: string,
	folder: string,
	{
		everyCategory = false,
		subfolders = [],
		title
	}: { everyCategory?: boolean; subfolders?: string[]; title?: string } = {}
): Promise<string | null> {
	const own = await canonicalizeRootFolderPath(folder);
	const roots = db.select({ id: rootFolders.id, path: rootFolders.path }).from(rootFolders).all();
	if (await findOverlappingRootFolder(folder, roots)) return 'it overlaps a library root folder';

	// Path mapping can fall back to the client's base folder, and a client can be
	// set up to unpack every download of a category into one folder.
	const clients = db
		.select({
			completed: downloadClients.downloadPathLocal,
			temp: downloadClients.tempPathLocal,
			categoryMap: downloadClients.categoryMap,
			movieCategory: downloadClients.movieCategory,
			tvCategory: downloadClients.tvCategory
		})
		.from(downloadClients)
		.all();
	const others = db
		.select({
			path: downloadQueue.outputPath,
			title: downloadQueue.title,
			status: downloadQueue.status,
			protocol: downloadQueue.protocol
		})
		.from(downloadQueue)
		.where(
			and(ne(downloadQueue.id, queueId), notInArray(downloadQueue.status, ['imported', 'removed']))
		)
		.all();
	const categories = clients.flatMap(({ categoryMap, movieCategory, tvCategory }) =>
		everyCategory ? [categoryMap?.music, movieCategory, tvCategory] : [categoryMap?.music]
	);
	const isCategory = (directory: string) =>
		categories.some((it) => it?.toLowerCase() === path.basename(directory).toLowerCase());
	if (isCategory(folder)) return 'it is the folder of a download client category';
	if (subfolders.some(isCategory)) return 'it holds the folder of a download client category';
	for (const { completed, temp } of clients) {
		for (const base of [completed, temp]) {
			if (base && isInside(await canonicalizeRootFolderPath(base), own)) {
				return 'it is a base folder of a download client';
			}
		}
	}
	for (const other of others) {
		// A failed attempt at the same release has the same path on record. It does
		// not keep the folder: the release is imported by now. A torrent of the
		// same title is another download, and its files may be seeding.
		const isEarlierAttempt =
			other.status === 'failed' && other.protocol === 'usenet' && other.title === title;
		if (title !== undefined && isEarlierAttempt) continue;
		if (other.path && isInside(await canonicalizeRootFolderPath(other.path), own)) {
			return 'another download in the queue uses it';
		}
	}
	return null;
}

/**
 * SABnzbd's Docker default is a completed folder relative to its own directory.
 * Unless the client has a local path, its finished job then counts as finished
 * only while the folder can be read here (see SABnzbdClient). Without the folder
 * the monitor would never take the job off the client and out of the queue.
 */
async function isNeededByClient(clientId: string): Promise<boolean> {
	const client = db
		.select({
			implementation: downloadClients.implementation,
			localPath: downloadClients.downloadPathLocal
		})
		.from(downloadClients)
		.where(eq(downloadClients.id, clientId))
		.get();
	if (client?.implementation !== 'sabnzbd' || client.localPath) return false;

	const instance = await getDownloadClientManager().getClientInstance(clientId);
	const completedFolder = await instance?.getDefaultSavePath();
	return !/^(\/|[A-Za-z]:[\\/]|\\\\)/.test(completedFolder ?? '');
}

/** Why something in the folder would be lost with it. */
async function whyNotFullyImported(
	folder: string,
	files: Array<{ file: string; isRegular: boolean }>,
	copies: ImportedCopy[]
): Promise<string | null> {
	const own = await fs.realpath(folder);
	const copyOf = new Map(copies.map((copy) => [copy.source, copy]));
	// The folder itself and every folder with imported music in or below it.
	const musicFolders = new Set([folder]);
	for (const { source } of copies) {
		for (let it = path.dirname(source); isInside(it, folder); it = path.dirname(it)) {
			musicFolders.add(it);
		}
	}

	for (const { file, isRegular } of files) {
		const relativePath = path.relative(folder, file);
		if (!isRegular) return `${relativePath} is not a regular file`;

		const copy = copyOf.get(file);
		const extension = path.extname(file).toLowerCase();
		if (copy) {
			if (!(await isInLibrary(copy, own))) return `${relativePath} is not in the library`;
		} else if (IMAGES.has(extension)) {
			// Scans and booklets have a folder of their own and exist nowhere else.
			if (!musicFolders.has(path.dirname(file))) return `${relativePath} is not beside the music`;
		} else if (!BY_PRODUCTS.has(extension)) {
			return `${relativePath} was not imported`;
		}
	}
	return null;
}

async function isInLibrary(copy: ImportedCopy, sourceFolder: string): Promise<boolean> {
	// A library file that is a link into the download is lost along with it.
	if (isInside(await fs.realpath(copy.target), sourceFolder)) return false;

	const [source, target] = await Promise.all([fs.stat(copy.source), fs.stat(copy.target)]);
	// One file under two paths: the library can be a second mount of the download
	// folder, and no path shows that. (Neither does this for one share mounted
	// twice as two devices, or for a pooled path beside the disk behind it.)
	if (source.dev === target.dev && source.ino === target.ino) return false;
	if (source.size !== target.size) return false;
	if (copy.existed && (await hashOf(copy.source)) !== (await hashOf(copy.target))) return false;

	await flushToDisk(copy.target);
	return true;
}

/** A copy can still be in memory only, and it is about to be the last one. */
async function flushToDisk(file: string): Promise<void> {
	// Windows flushes only a file that is open for writing.
	const handle = await fs.open(file, process.platform === 'win32' ? 'r+' : 'r');
	try {
		await handle.sync();
	} finally {
		await handle.close();
	}
}

async function hashOf(file: string): Promise<string> {
	const hash = createHash('sha256');
	for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
	return hash.digest('hex');
}

/** Whether `candidate` is `folder` or lies below it. */
function isInside(candidate: string, folder: string): boolean {
	return candidate === folder || candidate.startsWith(folder + path.sep);
}
