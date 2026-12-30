/**
 * File Transfer Service
 *
 * Handles moving/copying/hardlinking files from download location to library.
 * Always prefers hardlinks to save disk space and preserve source files.
 *
 * Transfer Strategy:
 * - ImportMode.Auto: Always try hardlink first (with copy fallback), then delete source if canMoveFiles=true
 * - ImportMode.Copy: Always copy (for cross-device or read-only sources)
 * - ImportMode.Move: Always move (for explicit move requests)
 * - ImportMode.HardlinkOrCopy: Hardlink with copy fallback, never delete source
 */

import {
	link,
	stat,
	statfs,
	readdir,
	unlink,
	rmdir,
	rename,
	lstat,
	readlink,
	realpath,
	symlink,
	open,
	chmod
} from 'fs/promises';
import { ensureMediaDirectory } from '#lib/server/filesystem/mkdir-helpers.js';
import { createReadStream, createWriteStream } from 'fs';
import { pipeline } from 'stream/promises';
import { join, dirname, basename, extname, parse, resolve } from 'path';
import { createChildLogger } from '#lib/logging/index.js';
import {
	VIDEO_EXTENSIONS,
	isVideoFile as isBaseVideoFile,
	DANGEROUS_EXTENSIONS,
	EXECUTABLE_EXTENSIONS
} from '#lib/config/constants.js';
import { relativeWithin } from '#lib/server/filesystem/path-within.js';

const logger = createChildLogger({ logDomain: 'imports' as const });

/** Destinations that are being written right now, and so hold a partial file. */
const copiesInProgress = new Set<string>();

/**
 * Copy a file without preserving the source mode bits. Node's built-in
 * copyFile performs an implicit fchmod on the destination after the data copy,
 * which fails with EPERM on filesystems without per-file permission bits
 * (exfat, FAT). A plain stream copy never chmods, so it succeeds everywhere;
 * permission handling is owned by applyFilePermissions where requested.
 */
async function copyFileNoChmod(source: string, dest: string): Promise<void> {
	await trackCopy(dest, () => pipeline(createReadStream(source), createWriteStream(dest)));
}

/** Run `copy`, with `dest` listed as unfinished until it settles. */
export async function trackCopy<T>(dest: string, copy: () => Promise<T>): Promise<T> {
	const destination = resolve(dest);
	copiesInProgress.add(destination);
	try {
		return await copy();
	} finally {
		copiesInProgress.delete(destination);
	}
}

/** Whether `filePath` is the unfinished destination of a running copy. */
export function isCopyInProgress(filePath: string): boolean {
	return copiesInProgress.has(resolve(filePath));
}

/**
 * Transfer mode for files (low-level operation)
 * Follows Radarr's TransferMode enum pattern
 */
export type TransferMode = 'hardlink' | 'copy' | 'move' | 'symlink' | 'skip-duplicate';

/**
 * Import mode for deciding how to transfer files (high-level intent)
 * Follows Radarr's ImportMode enum pattern
 *
 * @see Radarr: NzbDrone.Core/MediaFiles/MovieImport/ImportMode.cs
 */
export enum ImportMode {
	/**
	 * Auto-detect: Always try hardlink first (with copy fallback).
	 * If canMoveFiles=true, delete source after successful transfer.
	 * This is the recommended default for all imports.
	 */
	Auto = 'auto',

	/**
	 * Always move the file (rename or copy+delete)
	 * Only use when explicitly requested
	 */
	Move = 'move',

	/**
	 * Always copy (keep source intact)
	 * Use for read-only sources or when explicitly requested
	 */
	Copy = 'copy',

	/**
	 * Try hardlink first, fall back to copy, never delete source
	 * Use when you explicitly want to preserve source files
	 */
	HardlinkOrCopy = 'hardlinkOrCopy',

	/**
	 * Create a symlink in the library pointing at the source file.
	 * The source is never moved or deleted. If the source is itself a
	 * symlink, the library link resolves to the real target via realpath
	 * to avoid fragile chains.
	 */
	Symlink = 'symlink'
}

/**
 * Result of a file transfer operation
 */
export interface TransferResult {
	success: boolean;
	sourcePath: string;
	destPath: string;
	mode: TransferMode;
	error?: string;
	sizeBytes?: number;
}

/**
 * Options for file transfer with import mode support
 */
export interface TransferOptions {
	/** Import mode to use (default: Auto) */
	importMode?: ImportMode;
	/** Whether source can be moved (false = seeding torrent) */
	canMoveFiles?: boolean;
	/** Whether to preserve symlinks instead of copying target */
	preserveSymlinks?: boolean;
	/** Try hardlink before falling back to copy (default: true). Set false to always copy. */
	preferHardlink?: boolean;
	/**
	 * How the destination should be left permission-wise. Resolved from the
	 * source before the transfer and applied after it, here, so no caller can
	 * read the source after a move has deleted it.
	 */
	permissions?: { preservePermissions: boolean; chmodFile: string };
}

/**
 * Check if two paths are on the same filesystem (for hardlink compatibility)
 */
async function isSameFilesystem(path1: string, path2: string): Promise<boolean> {
	try {
		const stat1 = await stat(path1);
		const stat2 = await stat(dirname(path2)); // Check dest directory

		// Compare device IDs
		return stat1.dev === stat2.dev;
	} catch {
		return false;
	}
}

/**
 * Ensure a media directory exists, creating it (and any missing parents)
 * with traversable permissions. See `ensureMediaDirectory` for why this
 * can't just be a plain `mkdir`.
 */
export async function ensureDirectory(dirPath: string): Promise<void> {
	await ensureMediaDirectory(dirPath);
}

/**
 * Check if a file exists
 */
export async function fileExists(filePath: string): Promise<boolean> {
	try {
		await stat(filePath);
		return true;
	} catch {
		return false;
	}
}

/**
 * Get file size in bytes
 */
export async function getFileSize(filePath: string): Promise<number> {
	const stats = await stat(filePath);
	return stats.size;
}

/**
 * Check if a path is a symbolic link
 */
export async function isSymlink(filePath: string): Promise<boolean> {
	try {
		const stats = await lstat(filePath);
		return stats.isSymbolicLink();
	} catch {
		return false;
	}
}

/**
 * Transfer a single file using hardlink (preferred), symlink preservation, or copy
 *
 * @param source - Source file path
 * @param dest - Destination file path
 * @param preferHardlink - Whether to try hardlink first (default: true)
 * @param preserveSymlinks - Whether to preserve symlinks instead of copying content (default: false)
 * @returns Transfer result
 */
export async function transferFile(
	source: string,
	dest: string,
	preferHardlink = true,
	preserveSymlinks = false
): Promise<TransferResult> {
	try {
		// The destination is removed first, and here it is the only copy.
		if (await isSameFile(source, dest)) {
			throw new Error(`Source and destination are the same file: ${dest}`);
		}

		// A source that is gone must not cost the file that is already there.
		await stat(source);

		// Ensure destination directory exists
		await ensureDirectory(dirname(dest));

		// Check if destination already exists
		if (await fileExists(dest)) {
			logger.warn({ dest }, 'Destination file already exists, will overwrite');
			await unlink(dest);
		}

		// Check if source is a symlink and preservation is enabled
		if (preserveSymlinks && (await isSymlink(source))) {
			const linkTarget = await readlink(source);
			await symlink(linkTarget, dest);

			// Get size from the actual target for reporting (stat follows symlinks)
			const sizeBytes = await getFileSize(source);

			logger.debug({ source, dest, target: linkTarget }, 'Symlink preserved');

			return {
				success: true,
				sourcePath: source,
				destPath: dest,
				mode: 'symlink',
				sizeBytes
			};
		}

		// Get file size
		const sizeBytes = await getFileSize(source);

		// Try hardlink first if preferred
		if (preferHardlink) {
			const sameFs = await isSameFilesystem(source, dest);

			if (sameFs) {
				try {
					await link(source, dest);
					logger.debug({ source, dest }, 'File hardlinked successfully');

					return {
						success: true,
						sourcePath: source,
						destPath: dest,
						mode: 'hardlink',
						sizeBytes
					};
				} catch (error) {
					const err = error as NodeJS.ErrnoException;
					// isSameFilesystem()'s st_dev comparison can't see pool/disk
					// boundaries on FUSE-backed setups (e.g. Unraid mergerfs), so
					// link() can still throw EXDEV here even though the same-fs
					// check passed. Falling back to copy silently doubles disk
					// usage for the file's size, so this must be visible at the
					// default log floor (Issue #597), not buried at debug.
					logger.warn(
						{
							code: err.code,
							error: err.message,
							sourceDir: dirname(source),
							destDir: dirname(dest),
							sizeBytes
						},
						'Hardlink failed, falling back to copy (this duplicates disk usage for the file)'
					);
				}
			} else {
				logger.info(
					{
						source: basename(source),
						dest: basename(dest)
					},
					'Hardlink not possible (source and destination on different filesystems), falling back to copy'
				);
			}
		}

		// Fall back to copy
		await copyFileNoChmod(source, dest);
		logger.debug({ source, dest }, 'File copied successfully');

		return {
			success: true,
			sourcePath: source,
			destPath: dest,
			mode: 'copy',
			sizeBytes
		};
	} catch (error) {
		const err = error as Error;
		logger.error(
			{
				source,
				dest,
				error: err.message
			},
			'File transfer failed'
		);

		return {
			success: false,
			sourcePath: source,
			destPath: dest,
			mode: preferHardlink ? 'hardlink' : 'copy',
			error: err.message
		};
	}
}

/** Whether two paths that differ only by case lead to the same file. */
async function isOtherSpelling(first: string, second: string): Promise<boolean> {
	if (first.toLowerCase() !== second.toLowerCase()) return false;
	try {
		const [a, b] = await Promise.all([
			lstat(first, { bigint: true }),
			lstat(second, { bigint: true })
		]);
		return a.dev === b.dev && a.ino === b.ino;
	} catch {
		return false;
	}
}

/** The entry a path names, with the folders above it followed. */
async function entryOf(path: string): Promise<string> {
	return join(await realpath(dirname(path)), basename(path));
}

/**
 * Whether two paths lead to one file that has a single name on its disk. No
 * path shows this for a disk that is mounted twice, or for the short name that
 * Windows gives a file. A file with several hard links does not count: there
 * the destination can be another link, which may be replaced.
 */
async function isOnlyNameOfSource(source: string, dest: string): Promise<boolean> {
	try {
		const [a, b] = await Promise.all([
			stat(source, { bigint: true }),
			lstat(dest, { bigint: true })
		]);
		return (
			b.isFile() &&
			b.nlink === 1n &&
			b.ino !== 0n &&
			a.dev === b.dev &&
			a.ino === b.ino &&
			a.size === b.size &&
			a.mtimeNs === b.mtimeNs
		);
	} catch {
		return false;
	}
}

/**
 * Whether removing the destination removes the source: both name one entry,
 * as written or through a linked folder, the source is a link to the
 * destination, the two are spellings of one name on a case-insensitive disk,
 * or both lead to a file that has no other name. A hard link of the source is
 * another file.
 */
async function isSameFile(source: string, dest: string): Promise<boolean> {
	if (await isOnlyNameOfSource(source, dest)) return true;
	try {
		const [from, to] = [await entryOf(source), await entryOf(dest)];
		if (from === to || (await isOtherSpelling(from, to))) return true;
		const target = await realpath(source);
		return target === to || (await isOtherSpelling(target, to));
	} catch {
		// A folder that is not there, or a source that leads nowhere.
		return false;
	}
}

/**
 * Move a file (rename if same filesystem, copy+delete if different).
 *
 * Safety guarantees:
 * - Returns success immediately (no-op) when source and destination resolve
 *   to the same absolute path.
 * - Refuses to move a file when the destination is a child of the source
 *   (prevents recursive/degenerate moves that lose data).
 * - Verifies the source file exists BEFORE touching the destination, so a
 *   missing source fails cleanly without collateral damage.
 * - Only unlinks the destination when it is definitely a different file.
 */
export async function moveFile(source: string, dest: string): Promise<TransferResult> {
	try {
		const resolvedSource = resolve(source);
		const resolvedDest = resolve(dest);

		// No-op: source and destination are the same file.
		if (resolvedSource === resolvedDest) {
			let sizeBytes: number | undefined;
			try {
				sizeBytes = await getFileSize(resolvedSource);
			} catch {
				return {
					success: false,
					sourcePath: source,
					destPath: dest,
					mode: 'move',
					error: `Source and destination are the same path, but the file does not exist: ${resolvedSource}`
				};
			}
			return {
				success: true,
				sourcePath: source,
				destPath: dest,
				mode: 'move',
				sizeBytes
			};
		}

		// Parent-path collision: refuse to move a file into one of its own
		// descendant directories.  Pattern: Radarr's DiskTransferService.
		if (relativeWithin(resolvedSource, resolvedDest) !== null) {
			return {
				success: false,
				sourcePath: source,
				destPath: dest,
				mode: 'move',
				error: `Destination is a child of the source path: ${resolvedDest}`
			};
		}

		// Verify source exists BEFORE touching destination.
		let sizeBytes: number | undefined;
		try {
			sizeBytes = await getFileSize(resolvedSource);
		} catch (error) {
			return {
				success: false,
				sourcePath: source,
				destPath: dest,
				mode: 'move',
				error: `Source file not found: ${(error as Error).message}`
			};
		}

		await ensureDirectory(dirname(dest));

		// On a case-insensitive disk the new spelling of a name already exists: it is
		// the source, and neither removing it nor copying it onto itself keeps the data.
		if (await isOtherSpelling(resolvedSource, resolvedDest)) {
			await rename(source, dest);
			return {
				success: true,
				sourcePath: source,
				destPath: dest,
				mode: 'move',
				sizeBytes
			};
		}

		// The same for a file that has both paths through a second mount or a linked
		// folder. It is where it should be.
		if (await isOnlyNameOfSource(resolvedSource, resolvedDest)) {
			return {
				success: true,
				sourcePath: source,
				destPath: dest,
				mode: 'move',
				sizeBytes
			};
		}

		// Remove pre-existing destination (safe - we already confirmed source !== dest).
		if (await fileExists(dest)) {
			await unlink(dest);
		}

		// Try rename first (fast if same filesystem).
		try {
			await rename(source, dest);
			return {
				success: true,
				sourcePath: source,
				destPath: dest,
				mode: 'move',
				sizeBytes
			};
		} catch {
			// Cross-device move - copy then delete source.
			await copyFileNoChmod(source, dest);
			await unlink(source);

			return {
				success: true,
				sourcePath: source,
				destPath: dest,
				mode: 'move',
				sizeBytes
			};
		}
	} catch (error) {
		return {
			success: false,
			sourcePath: source,
			destPath: dest,
			mode: 'move',
			error: (error as Error).message
		};
	}
}

/**
 * Creates a symlink at `dest` pointing to `source`. If `source` is itself a
 * symlink, `realpath` is used to resolve the full chain so the library link
 * points at the real file rather than creating a fragile chain through the
 * download folder.
 */
export async function createSymlinkImport(source: string, dest: string): Promise<TransferResult> {
	try {
		// A link to itself leads nowhere, and the destination is the only copy.
		if (await isSameFile(source, dest)) {
			throw new Error(`Source and destination are the same file: ${dest}`);
		}

		// A broken link is linked to all the same. A path that is not there at all
		// must not cost the file that is at the destination.
		await lstat(source);

		await ensureDirectory(dirname(dest));

		// Use lstat (not stat) so we detect and remove dangling symlinks too;
		// stat follows the link and throws ENOENT if the target is gone, which
		// would leave the stale symlink in place and cause symlink() to fail with EEXIST.
		try {
			await lstat(dest);
			await unlink(dest);
		} catch {
			// dest doesn't exist - nothing to remove
		}

		// Resolve any symlink chain so the library link is as stable as possible
		let linkTarget = source;
		if (await isSymlink(source)) {
			try {
				linkTarget = await realpath(source);
			} catch {
				// Broken or inaccessible symlink - fall back to the source path directly
				linkTarget = source;
			}
		}

		await symlink(linkTarget, dest);

		let sizeBytes: number | undefined;
		try {
			sizeBytes = await getFileSize(source);
		} catch {
			// non-fatal
		}

		logger.debug({ source, dest, linkTarget }, '[FileTransfer] Symlink import created');

		return { success: true, sourcePath: source, destPath: dest, mode: 'symlink', sizeBytes };
	} catch (error) {
		return {
			success: false,
			sourcePath: source,
			destPath: dest,
			mode: 'symlink',
			error: (error as Error).message
		};
	}
}

/**
 * Transfer a file using ImportMode to determine the transfer strategy.
 * Follows Radarr's pattern for handling seeding torrents vs usenet.
 *
 * @param source - Source file path
 * @param dest - Destination file path
 * @param options - Transfer options including ImportMode and canMoveFiles
 * @returns Transfer result
 */
export async function transferFileWithMode(
	source: string,
	dest: string,
	options: TransferOptions = {}
): Promise<TransferResult> {
	const {
		importMode = ImportMode.Auto,
		canMoveFiles = true,
		preserveSymlinks = false,
		preferHardlink = true
	} = options;

	// Resolved while the source still exists: the move paths below delete it.
	const permissionMode = options.permissions
		? await resolvePermissionMode(source, options.permissions)
		: null;

	// Determine effective transfer mode based on ImportMode
	let effectiveMode: ImportMode;
	let deleteSourceAfter = false;

	switch (importMode) {
		case ImportMode.Auto:
			// Always use hardlink/copy first (hardlink is instant and space-efficient)
			// If canMoveFiles=true, we'll delete source after successful transfer
			effectiveMode = ImportMode.HardlinkOrCopy;
			deleteSourceAfter = canMoveFiles;
			logger.debug(
				{
					canMoveFiles,
					deleteSourceAfter,
					source: basename(source)
				},
				'Auto import mode: hardlink first, delete source after'
			);
			break;

		case ImportMode.Move:
		case ImportMode.Copy:
		case ImportMode.HardlinkOrCopy:
		case ImportMode.Symlink:
			effectiveMode = importMode;
			break;

		default:
			effectiveMode = ImportMode.HardlinkOrCopy;
	}

	// Execute based on effective mode
	let result: TransferResult;

	switch (effectiveMode) {
		case ImportMode.Move:
			result = await moveFile(source, dest);
			break;

		case ImportMode.Copy:
			result = await transferFile(source, dest, false, preserveSymlinks);
			break;

		case ImportMode.Symlink:
			result = await createSymlinkImport(source, dest);
			break;

		case ImportMode.HardlinkOrCopy:
		default:
			result = await transferFile(source, dest, preferHardlink, preserveSymlinks);
			break;
	}

	// If transfer succeeded and we should delete source, do it now
	if (result.success && deleteSourceAfter) {
		try {
			await unlink(source);
			logger.debug(
				{
					source: basename(source)
				},
				'Source file deleted after successful hardlink/copy'
			);
			// Update mode to reflect the full operation
			result.mode = 'move';
		} catch (error) {
			// Non-fatal: file is already in library, source deletion is just cleanup
			logger.warn(
				{
					source,
					error: (error as Error).message
				},
				'Failed to delete source after transfer (non-fatal)'
			);
		}
	}

	// The transfer owns the destination's final mode: a copy lands at the
	// process umask (0600 in the container) and a move inherits whatever the
	// source had, so normalizing here is the only place that sees both.
	if (result.success && permissionMode !== null && result.mode !== 'symlink') {
		await applyFileMode(dest, permissionMode);
	}

	return result;
}

/**
 * Recursively find files in a directory
 */
async function findFilesRecursive(dir: string, extensions?: string[]): Promise<string[]> {
	const files: string[] = [];

	try {
		const entries = await readdir(dir, { withFileTypes: true });

		for (const entry of entries) {
			const fullPath = join(dir, entry.name);

			if (entry.isDirectory()) {
				// Skip hidden directories and system folders
				if (entry.name.startsWith('.') || entry.name.startsWith('@')) {
					continue;
				}
				const subFiles = await findFilesRecursive(fullPath, extensions);
				files.push(...subFiles);
			} else if (entry.isFile()) {
				// Filter by extension if specified
				if (extensions && extensions.length > 0) {
					const ext = extname(entry.name).toLowerCase();
					if (!extensions.includes(ext)) {
						// Fallback: check magic numbers for extensionless files
						if (ext === '' && (await isVideoFileByMagic(fullPath))) {
							files.push(fullPath);
						}
						continue;
					}
				}
				files.push(fullPath);
			} else if (entry.isSymbolicLink()) {
				// Dirent symlinks are neither files nor directories.
				// Include symlinked files (useful for Altmount/NZBDav Rclone mounts),
				// but avoid recursing through symlinked directories.
				try {
					const targetStats = await stat(fullPath);
					if (!targetStats.isFile()) {
						continue;
					}
				} catch {
					// Broken/unreadable symlink - skip
					continue;
				}

				// Filter by extension if specified
				if (extensions && extensions.length > 0) {
					const ext = extname(entry.name).toLowerCase();
					if (!extensions.includes(ext)) {
						// Fallback: check magic numbers for extensionless symlinked files
						if (ext === '' && (await isVideoFileByMagic(fullPath))) {
							files.push(fullPath);
						}
						continue;
					}
				}
				files.push(fullPath);
			}
		}
	} catch (error) {
		logger.warn(
			{
				dir,
				error: (error as Error).message
			},
			'Failed to read directory'
		);
	}

	return files;
}

const FILE_TRANSFER_EXTRA_EXTENSIONS = ['.strm'] as const;

export function isVideoFile(filePath: string): boolean {
	return isBaseVideoFile(filePath, FILE_TRANSFER_EXTRA_EXTENSIONS);
}

/**
 * Video file magic number signatures for fallback detection
 */
interface MagicSignature {
	magic: Buffer;
	offset: number;
	format: string;
	extra?: { magic: Buffer; offset: number };
}

const VIDEO_MAGIC_SIGNATURES: MagicSignature[] = [
	{ magic: Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), offset: 0, format: 'mkv/webm' },
	{ magic: Buffer.from('ftyp'), offset: 4, format: 'mp4/mov/m4v' },
	{
		magic: Buffer.from('RIFF'),
		offset: 0,
		format: 'avi',
		extra: { magic: Buffer.from('AVI '), offset: 8 }
	},
	{ magic: Buffer.from('FLV'), offset: 0, format: 'flv' }
];

/**
 * Check if a file is a video by reading its magic bytes.
 * Used as fallback when file has no extension.
 */
export async function isVideoFileByMagic(filePath: string): Promise<boolean> {
	let fd;
	try {
		fd = await open(filePath, 'r');
		const buffer = Buffer.alloc(12);
		await fd.read(buffer, 0, 12, 0);

		for (const sig of VIDEO_MAGIC_SIGNATURES) {
			const slice = buffer.subarray(sig.offset, sig.offset + sig.magic.length);
			if (slice.equals(sig.magic)) {
				// Additional check for formats that need secondary verification (like AVI)
				if (sig.extra) {
					const extraSlice = buffer.subarray(
						sig.extra.offset,
						sig.extra.offset + sig.extra.magic.length
					);
					if (!extraSlice.equals(sig.extra.magic)) continue;
				}
				return true;
			}
		}
		return false;
	} catch {
		return false;
	} finally {
		await fd?.close();
	}
}

/**
 * Find all video files in a directory
 */
export async function findVideoFiles(dir: string): Promise<string[]> {
	return findFilesRecursive(dir, [...VIDEO_EXTENSIONS, '.strm']);
}

/**
 * Returns available disk space in bytes for the filesystem containing `targetPath`.
 * Throws if the path doesn't exist or statfs fails.
 */
export async function getAvailableDiskSpaceBytes(targetPath: string): Promise<number> {
	const fs = await statfs(targetPath);
	return fs.bavail * fs.bsize;
}

/**
 * Checks whether the filesystem containing `targetPath` has at least
 * `minimumFreeSpaceGb` GB of free space. Returns false (not enough space) or
 * true (ok). Never throws - logs a warning and returns true on stat failure so
 * that a transient error doesn't block every import.
 */
export async function hasSufficientDiskSpace(
	targetPath: string,
	minimumFreeSpaceGb: number
): Promise<boolean> {
	if (minimumFreeSpaceGb <= 0) return true;
	try {
		const available = await getAvailableDiskSpaceBytes(targetPath);
		const minimumBytes = minimumFreeSpaceGb * 1024 * 1024 * 1024;
		return available >= minimumBytes;
	} catch (err) {
		logger.warn(
			{ targetPath, error: err instanceof Error ? err.message : String(err) },
			'[FileTransfer] Could not check disk space - allowing import to proceed'
		);
		return true;
	}
}

/** Default file mode applied when neither chmodFile nor preservePermissions is configured. */
const DEFAULT_MEDIA_FILE_MODE = 0o644;

/**
 * Resolves the mode a transferred file must end up with, reading it from the
 * source **before** the transfer runs.
 * Priority: explicit `chmodFile` value > `preservePermissions` (the source's
 * own mode) > default 644.
 *
 * The default matters because of the container's umask: the entrypoint sets
 * a process-wide `umask 077` to keep app-internal secrets private, but that
 * also applies to a freshly copied/moved media file, which would otherwise
 * land `0600` - unreadable by a media server running under a different UID
 * (e.g. Plex). A hardlinked file shares the source's inode/mode already, so
 * this intentionally still normalizes it to 644 for consistency across
 * transfer modes rather than leaving it at whatever the source happened to
 * have. See GitHub issue #617.
 *
 * This must run before the transfer: a move deletes the source, and stat-ing
 * a path that no longer exists used to leave the destination at the umask
 * mode with nothing but a warning in the log.
 */
export async function resolvePermissionMode(
	sourcePath: string,
	options: { preservePermissions: boolean; chmodFile: string }
): Promise<number> {
	if (options.chmodFile) {
		const explicit = parseInt(options.chmodFile, 8);
		if (!Number.isNaN(explicit)) return explicit;
		logger.warn(
			{ chmodFile: options.chmodFile },
			'[FileTransfer] Invalid chmodFile setting; using the default media file mode'
		);
		return DEFAULT_MEDIA_FILE_MODE;
	}
	if (!options.preservePermissions) return DEFAULT_MEDIA_FILE_MODE;
	try {
		const sourceStat = await stat(sourcePath);
		return sourceStat.mode & 0o777;
	} catch (err) {
		logger.warn(
			{ sourcePath, error: (err as Error).message },
			'[FileTransfer] Could not read source permissions; using the default media file mode'
		);
		return DEFAULT_MEDIA_FILE_MODE;
	}
}

/**
 * Applies an already-resolved mode to `destPath` after a transfer.
 * Never throws - logs a warning on failure so a permission error never blocks an import.
 * A hard link keeps the owner of the original, so its mode often cannot be
 * changed: that only matters when it lacks some of the access asked for.
 */
export async function applyFileMode(destPath: string, mode: number): Promise<void> {
	try {
		await chmod(destPath, mode);
	} catch (err) {
		const current = await stat(destPath).then(
			(file) => file.mode,
			() => 0
		);
		if ((current & mode) === mode) return;
		logger.warn(
			{ destPath, mode: mode.toString(8), error: (err as Error).message },
			'[FileTransfer] Failed to apply file permissions'
		);
	}
}

/**
 * Copies or moves sidecar files (subtitles, NFO, artwork, etc.) from `sourceDir`
 * to `destDir`. Only files whose lowercase extension appears in `extensions` are
 * transferred. The source directory is scanned non-recursively. Files that already
 * exist at the destination are skipped with a warning.
 *
 * `doMove` mirrors what happened to the main video file: true = move, false = copy.
 */
const ALWAYS_BLOCKED_EXTS = new Set<string>([
	...(DANGEROUS_EXTENSIONS as readonly string[]),
	...(EXECUTABLE_EXTENSIONS as readonly string[])
]);

export async function copyExtraFiles(
	sourceDir: string,
	destDir: string,
	extensions: string[],
	doMove: boolean,
	permissions?: { preservePermissions: boolean; chmodFile: string }
): Promise<void> {
	if (extensions.length === 0) return;
	const normalizedExts = extensions
		.map((e) => (e.startsWith('.') ? e.toLowerCase() : `.${e.toLowerCase()}`))
		.filter((e) => !ALWAYS_BLOCKED_EXTS.has(e));
	let entries: string[];
	try {
		entries = await readdir(sourceDir);
	} catch {
		return;
	}
	for (const name of entries) {
		const ext = extname(name).toLowerCase();
		if (!normalizedExts.includes(ext)) continue;
		const src = join(sourceDir, name);
		const dst = join(destDir, name);
		try {
			const srcStat = await stat(src);
			if (!srcStat.isFile()) continue;
			if (await fileExists(dst)) {
				logger.debug({ dst }, '[FileTransfer] Extra file already exists at destination, skipping');
				continue;
			}
			// Resolve the mode while the source still exists: a move below
			// removes it, and a post-move read cannot recover its mode.
			const mode = permissions ? await resolvePermissionMode(src, permissions) : null;
			if (doMove) {
				await moveFile(src, dst);
			} else {
				await copyFileNoChmod(src, dst);
			}
			if (mode !== null) {
				await applyFileMode(dst, mode);
			}
			logger.debug({ src, dst, doMove }, '[FileTransfer] Imported extra file');
		} catch (err) {
			logger.warn(
				{ src, dst, error: (err as Error).message },
				'[FileTransfer] Failed to import extra file'
			);
		}
	}
}

/**
 * Moves `filePath` into a `.trash` folder at the root of the library, preserving
 * the path structure beneath `rootFolderPath` so files from different media never
 * collide. The original file is removed; the DB record is untouched by this call.
 */
export async function moveToRecycleBin(filePath: string, rootFolderPath: string): Promise<void> {
	const relativePath =
		relativeWithin(rootFolderPath, filePath) ?? filePath.slice(parse(filePath).root.length);
	const trashPath = join(rootFolderPath, '.trash', relativePath);
	const result = await moveFile(filePath, trashPath);
	if (!result.success) {
		throw new Error(`Failed to move file to recycle bin: ${result.error}`);
	}
	logger.info({ from: filePath, to: trashPath }, '[FileTransfer] Moved file to recycle bin');
}

/**
 * Delete (or recycle, when enabled) a physical file. Centralizes the
 * recycle-vs-unlink decision so every movie-file delete path honors the
 * global recycleEnabled setting consistently. No-op when the file is missing.
 * Filesystem errors PROPAGATE - callers are expected to catch (each delete
 * path wraps this in its own try/catch and continues with DB cleanup).
 */
export async function deletePhysicalFile(
	filePath: string,
	recycleEnabled: boolean,
	rootFolderPath: string
): Promise<void> {
	try {
		await stat(filePath);
	} catch (error) {
		// Only a file that is gone needs no deletion: one that cannot be reached
		// (EACCES, EIO) is still there, and the caller has to know.
		if (isMissingFileError(error)) return;
		throw error;
	}
	if (recycleEnabled) {
		await moveToRecycleBin(filePath, rootFolderPath);
	} else {
		await unlink(filePath);
	}
}

/**
 * Whether the storage of a root folder is there. An unmounted share leaves an
 * empty folder or none, and every file in it then looks as if it was deleted.
 */
export async function isRootFolderAvailable(rootFolderPath: string): Promise<boolean> {
	try {
		return (await readdir(rootFolderPath)).length > 0;
	} catch {
		return false;
	}
}

/** Whether a filesystem error says that the file is not there (any more). */
export function isMissingFileError(error: unknown): boolean {
	const code = (error as NodeJS.ErrnoException | null)?.code;
	return code === 'ENOENT' || code === 'ENOTDIR';
}

/**
 * Walks up from `startPath` toward `stopAt`, removing each directory that is
 * empty (no remaining files or subdirectories). Stops before removing `stopAt`
 * itself. Safe to call after a move; silently skips non-empty dirs.
 */
export async function removeEmptyDirectories(startPath: string, stopAt: string): Promise<void> {
	let current = startPath;

	while (relativeWithin(stopAt, current) !== null) {
		let entries: string[];
		try {
			const dirEntries = await readdir(current);
			entries = dirEntries;
		} catch {
			break;
		}

		if (entries.length > 0) break;

		try {
			await rmdir(current);
			logger.debug({ dir: current }, '[FileTransfer] Removed empty directory after move');
		} catch {
			break;
		}

		current = dirname(current);
	}
}
