/**
 * Library scan for music root folders.
 *
 * A video scan asks "which of these files is the movie/episode I already
 * track?" - the catalog comes first. Music is the other way round: an album
 * folder arrives with tags, gets identified against MusicBrainz, and the album
 * is created from that identity. That is why this is a separate walker and not
 * another branch inside `DiskScanService`: the unit is the album folder, the
 * source of truth is the tag block, and the outcome is a new row rather than a
 * match to an existing one.
 *
 * Adoption, not copying: the files are already under the library root, so the
 * scan records them where they are. `MusicImportService.adoptFolder` owns that
 * half; this module only decides which folder is which album.
 */

import { existsSync } from 'node:fs';
import path from 'node:path';
import { and, eq } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { albums, trackFiles, tracks, unmatchedFiles } from '#lib/server/db/schema.js';
import { createChildLogger } from '#lib/logging/index.js';
import { isCopyInProgress } from '#lib/server/downloadClients/import/FileTransfer.js';
import {
	collectAudioFiles,
	groupAudioFiles,
	stepOutOfDiscFolder,
	type AudioAlbumFolder
} from './audio-folder.js';
import { pickCatalogAlbum, pickReleaseGroup, type AlbumCandidate } from './release-match.js';
import { addOneMusicAlbum } from './addAlbum.js';
import { catalogAlbum } from './deezerCatalogAlbum.js';
import { musicBrainz, pickPrimaryRelease } from './musicbrainz.js';
import { musicAlbumService } from './MusicAlbumService.js';
import { musicImportService } from './MusicImportService.js';
import { musicScanIssueService } from './MusicScanIssueService.js';
import { buildMusicMatches, searchCatalogAlbum } from './library-match.js';

const logger = createChildLogger({ module: 'MusicDiskScan', logDomain: 'scans' });

/** How one folder fared. Kept for the log line and for tests. */
export interface MusicScanFolderResult {
	folder: string;
	album: string | null;
	artist: string | null;
	status: 'imported' | 'skipped' | 'unmatched' | 'failed';
	albumId?: string;
	reason?: string;
}

export interface MusicScanSummary {
	filesScanned: number;
	filesImported: number;
	/** Rows dropped because their file is gone (deletion reconciliation). */
	filesRemoved: number;
	/** Albums whose last file disappeared; they stay as metadata, marked missing. */
	albumsCleared: number;
	folders: number;
	imported: number;
	skipped: number;
	unmatched: number;
	failed: number;
	results: MusicScanFolderResult[];
}

export interface MusicScanProgress {
	/** Audio files found by the walk; known before the first folder is processed. */
	filesSeen: number;
	foldersSeen: number;
	currentFolder?: string;
}

export interface MusicScanOptions {
	rootFolderId: string;
	rootPath: string;
	libraryId: string;
	/** Checked between folders, so a cancel does not wait for a whole library. */
	isAborted?: () => boolean;
	onProgress?: (progress: MusicScanProgress) => void;
}

/** Files already recorded against an album in this root, by absolute path. */
function trackedPaths(rootFolderId: string): Set<string> {
	const rows = db
		.select({ albumPath: albums.path, relativePath: trackFiles.relativePath })
		.from(trackFiles)
		.innerJoin(albums, eq(trackFiles.albumId, albums.id))
		.where(eq(albums.rootFolderId, rootFolderId))
		.all();

	return new Set(
		rows.flatMap((row) => (row.albumPath ? [path.join(row.albumPath, row.relativePath)] : []))
	);
}

/** Drop music rows whose file has since gone or been renamed, or is now tracked. */
function dropStaleRows(rootFolderId: string): void {
	const tracked = trackedPaths(rootFolderId);
	const rows = db
		.select({ id: unmatchedFiles.id, path: unmatchedFiles.path })
		.from(unmatchedFiles)
		.where(
			and(eq(unmatchedFiles.rootFolderId, rootFolderId), eq(unmatchedFiles.mediaType, 'music'))
		)
		.all();
	for (const row of rows) {
		if (tracked.has(row.path) || !existsSync(row.path)) {
			db.delete(unmatchedFiles).where(eq(unmatchedFiles.id, row.id)).run();
		}
	}
}

/**
 * Put an unmatched file back on the album it came from, as a TV rescan does
 * with an episode under its series. False leaves the row for the normal flow.
 */
export async function relinkReleasedFile(
	row: typeof unmatchedFiles.$inferSelect
): Promise<boolean> {
	const previous = row.suggestedMatches?.[0];
	if (row.reason !== 'released' || !previous || !('musicId' in previous)) return false;
	if (previous.musicId.kind !== 'album') return false;
	try {
		await musicImportService.adoptFile(previous.musicId.id, row.path, {
			rootFolderId: row.rootFolderId
		});
		return true;
	} catch (error) {
		logger.warn(
			{ path: row.path, err: error instanceof Error ? error.message : String(error) },
			'[MusicDiskScan] could not relink an unmatched file'
		);
		return false;
	}
}

async function relinkReleasedFiles(rootFolderId: string): Promise<void> {
	const rows = db
		.select()
		.from(unmatchedFiles)
		.where(
			and(eq(unmatchedFiles.rootFolderId, rootFolderId), eq(unmatchedFiles.reason, 'released'))
		)
		.all();
	for (const row of rows) await relinkReleasedFile(row);
}

/** A folder's files that a scan may still act on: not released, not yet tracked. */
function pendingFiles(group: AudioAlbumFolder, tracked: Set<string>): AudioAlbumFolder {
	return { ...group, files: group.files.filter((file) => !tracked.has(file.absolutePath)) };
}

function isBeingCopied(group: AudioAlbumFolder): boolean {
	return group.files.some((file) => isCopyInProgress(file.absolutePath));
}

/**
 * Add the album from Deezer when its search identifies the folder outright.
 * Null means "ask MusicBrainz": no single exact match, fewer catalog tracks
 * than the folder holds (the wrong edition), or Deezer unreachable.
 */
async function addFromDeezer(group: AudioAlbumFolder, options: MusicScanOptions) {
	try {
		const match = pickCatalogAlbum(
			{ album: group.album, artist: group.artist, year: group.year },
			await searchCatalogAlbum(group.artist, group.album)
		);
		if (!match) return null;

		const catalog = await catalogAlbum(match.deezerAlbumId);
		if (catalog.tracks.length < group.files.length) return null;

		return await addOneMusicAlbum(
			{ deezerAlbumId: match.deezerAlbumId },
			{
				libraryId: options.libraryId,
				rootFolderId: options.rootFolderId,
				monitored: true,
				searchOnAdd: false,
				qualityProfileId: null
			}
		);
	} catch (error) {
		logger.warn(
			{ folder: group.folder, err: error instanceof Error ? error.message : String(error) },
			'[MusicDiskScan] Deezer match failed, trying MusicBrainz'
		);
		return null;
	}
}

async function addFromMusicBrainz(group: AudioAlbumFolder, options: MusicScanOptions) {
	const candidate: AlbumCandidate = {
		album: group.album,
		artist: group.artist,
		year: group.year
	};

	const results = await musicBrainz.searchReleaseGroups({
		artist: group.artist ?? undefined,
		album: group.album ?? undefined,
		limit: 10
	});
	const releaseGroup = pickReleaseGroup(candidate, results);
	if (!releaseGroup) {
		throw new UnmatchedAlbumError('no confident MusicBrainz match');
	}

	const editions = await musicBrainz.getReleaseGroupReleases(releaseGroup.mbid);
	const primary = pickPrimaryRelease(editions);
	if (!primary) throw new UnmatchedAlbumError('release group has no editions');

	const release = await musicBrainz.getRelease(primary.mbid);
	return musicAlbumService.addAlbum({
		releaseGroup,
		release,
		libraryId: options.libraryId,
		rootFolderId: options.rootFolderId,
		monitored: true,
		qualityProfileId: null
	});
}

/** Identify the album (Deezer, then MusicBrainz), then adopt the folder's files. */
async function adoptFolder(
	group: AudioAlbumFolder,
	pending: AudioAlbumFolder,
	options: MusicScanOptions
): Promise<{ albumId: string; filesImported: number }> {
	const added = (await addFromDeezer(group, options)) ?? (await addFromMusicBrainz(group, options));

	const existing = db
		.select({ path: albums.path, hasFile: albums.hasFile })
		.from(albums)
		.where(eq(albums.id, added.albumId))
		.get();
	if (isDuplicateAdoption(added.created, existing, group.folder)) {
		throw new DuplicateAlbumError(`already in the library at ${existing?.path}`);
	}

	// Only the files still waiting: the folder may also hold ones the user
	// released, or linked to another album.
	const imported = await musicImportService.adoptFolder(added.albumId, group.folder, {
		rootFolderId: options.rootFolderId,
		only: new Set(pending.files.map((file) => file.absolutePath))
	});
	return { albumId: added.albumId, filesImported: imported.filesImported };
}

/**
 * Write (or refresh) the Unmatched rows for an album folder a scan could not
 * identify: one per file, like episodes, so a person can send a single track
 * somewhere else. The candidates are per album, so they are looked up once.
 * False when an import recorded every file during that lookup.
 */
async function recordUnmatchedMusicFolder(
	group: AudioAlbumFolder,
	options: MusicScanOptions
): Promise<boolean> {
	// The same candidates a manual search would return, minus bare artists:
	// a single file can only be linked to an album.
	const suggestedMatches = (await buildMusicMatches(group.artist, group.album))
		.flatMap(({ musicId, artistName = '', title, trackCount, coverUrl, confidence }) =>
			musicId && musicId.kind !== 'artist' && musicId.kind !== 'newArtist'
				? [{ musicId, title, artistName, trackCount, coverUrl, confidence }]
				: []
		)
		.slice(0, 5);
	const values = {
		rootFolderId: options.rootFolderId,
		mediaType: 'music',
		parsedTitle: group.album,
		parsedArtist: group.artist,
		suggestedMatches,
		reason: 'no_match',
		discoveredAt: new Date().toISOString()
	};
	// Older scans wrote one row for the whole folder.
	db.delete(unmatchedFiles).where(eq(unmatchedFiles.path, group.folder)).run();
	const { files } = pendingFiles(group, trackedPaths(options.rootFolderId));
	for (const file of files) {
		const row = { ...values, size: file.sizeBytes };
		db.insert(unmatchedFiles)
			.values({ ...row, path: file.absolutePath })
			.onConflictDoUpdate({ target: unmatchedFiles.path, set: row })
			.run();
	}
	return files.length > 0;
}

class UnmatchedAlbumError extends Error {}

class DuplicateAlbumError extends Error {}

/**
 * A second folder for an album the library already holds is a duplicate, not
 * a re-adoption: adopting it would move `albums.path` and leave the first
 * copy's rows pointing at files the album no longer names.
 */
export function isDuplicateAdoption(
	created: boolean,
	existing: { path: string | null; hasFile: boolean | null } | undefined,
	folder: string
): boolean {
	if (created || !existing?.hasFile || !existing.path) return false;
	return path.resolve(existing.path) !== path.resolve(folder);
}

/**
 * Drop rows whose file no longer exists and re-derive the track and album
 * `has_file` flags from what is left.
 *
 * Only called once a walk has found audio: an unmounted root also looks like
 * "no files", and clearing a library because a mount went away is worse than
 * leaving a stale row until the next successful scan. The check is a stat per
 * tracked file, not a dependence on the walk, so a file the walker skipped
 * for its own reasons is never treated as deleted.
 */
export function reconcileRemovedFiles(rootFolderId: string): { files: number; albums: number } {
	const rows = db
		.select({
			id: trackFiles.id,
			albumId: trackFiles.albumId,
			trackId: trackFiles.trackId,
			relativePath: trackFiles.relativePath,
			albumPath: albums.path
		})
		.from(trackFiles)
		.innerJoin(albums, eq(trackFiles.albumId, albums.id))
		.where(eq(albums.rootFolderId, rootFolderId))
		.all();

	const gone = rows.filter(
		(row) => row.albumPath && !existsSync(path.join(row.albumPath, row.relativePath))
	);
	if (gone.length === 0) return { files: 0, albums: 0 };

	const albumsTouched = new Set<string>();
	const tracksTouched = new Set<string>();
	for (const row of gone) {
		db.delete(trackFiles).where(eq(trackFiles.id, row.id)).run();
		albumsTouched.add(row.albumId);
		if (row.trackId) tracksTouched.add(row.trackId);
	}

	for (const trackId of tracksTouched) {
		const remaining = db
			.select({ id: trackFiles.id })
			.from(trackFiles)
			.where(eq(trackFiles.trackId, trackId))
			.get();
		db.update(tracks)
			.set({ hasFile: Boolean(remaining) })
			.where(eq(tracks.id, trackId))
			.run();
	}

	for (const albumId of albumsTouched) {
		const remaining = db
			.select({ id: trackFiles.id })
			.from(trackFiles)
			.where(eq(trackFiles.albumId, albumId))
			.get();
		db.update(albums)
			.set({ hasFile: Boolean(remaining) })
			.where(eq(albums.id, albumId))
			.run();
	}

	logger.info(
		{ files: gone.length, albums: albumsTouched.size },
		'[MusicDiskScan] removed track files missing from disk'
	);
	return { files: gone.length, albums: albumsTouched.size };
}

/**
 * Scan one music root folder: walk, group into albums, match, adopt.
 *
 * A folder whose files are all already recorded is skipped before any network
 * call, so a second scan of an unchanged library costs one walk and no
 * MusicBrainz requests.
 */
export async function scanMusicRootFolder(options: MusicScanOptions): Promise<MusicScanSummary> {
	const summary: MusicScanSummary = {
		filesScanned: 0,
		filesImported: 0,
		filesRemoved: 0,
		albumsCleared: 0,
		folders: 0,
		imported: 0,
		skipped: 0,
		unmatched: 0,
		failed: 0,
		results: []
	};

	const files = await collectAudioFiles(options.rootPath);
	summary.filesScanned = files.length;
	if (files.length === 0) return summary;

	const reconciled = reconcileRemovedFiles(options.rootFolderId);
	summary.filesRemoved = reconciled.files;
	summary.albumsCleared = reconciled.albums;

	dropStaleRows(options.rootFolderId);
	await relinkReleasedFiles(options.rootFolderId);
	const groups = groupAudioFiles(files);
	summary.folders = groups.length;
	const tracked = trackedPaths(options.rootFolderId);

	const skip = (group: AudioAlbumFolder, reason: string) => {
		summary.skipped += 1;
		summary.results.push({
			folder: group.folder,
			album: group.album,
			artist: group.artist,
			status: 'skipped',
			reason
		});
	};

	for (const group of groups) {
		if (options.isAborted?.()) break;

		options.onProgress?.({
			filesSeen: files.length,
			foldersSeen: summary.results.length,
			currentFolder: group.folder
		});

		const pending = pendingFiles(group, tracked);
		if (pending.files.length === 0) {
			skip(group, 'already in the library');
			continue;
		}

		// The import records the whole album when its last file is copied.
		if (isBeingCopied(group)) {
			skip(group, 'being imported');
			continue;
		}

		if (!group.album) {
			if (!(await recordUnmatchedMusicFolder(pending, options))) {
				skip(group, 'already in the library');
				continue;
			}
			summary.unmatched += 1;
			summary.results.push({
				folder: group.folder,
				album: null,
				artist: group.artist,
				status: 'unmatched',
				reason: 'no album tag and the folder name has no album title'
			});
			// One audit line per unmatched folder: this is the only record of
			// what a scan could not identify, and it must be actionable.
			logger.warn(
				{ folder: group.folder, artist: group.artist },
				'[MusicDiskScan] album not identified'
			);
			continue;
		}

		try {
			const adopted = await adoptFolder(group, pending, options);
			summary.imported += 1;
			summary.filesImported += adopted.filesImported;
			summary.results.push({
				folder: group.folder,
				album: group.album,
				artist: group.artist,
				status: 'imported',
				albumId: adopted.albumId
			});
			// Adoption cleared the file rows; this clears an older whole-folder row.
			await db.delete(unmatchedFiles).where(eq(unmatchedFiles.path, group.folder));
			logger.info(
				{ folder: group.folder, albumId: adopted.albumId, files: adopted.filesImported },
				'[MusicDiskScan] album adopted'
			);
		} catch (error) {
			if (error instanceof DuplicateAlbumError) {
				skip(group, error.message);
				logger.warn(
					{ folder: group.folder, reason: error.message },
					'[MusicDiskScan] duplicate album folder skipped'
				);
				continue;
			}

			if (error instanceof UnmatchedAlbumError) {
				if (!(await recordUnmatchedMusicFolder(pending, options))) {
					skip(group, 'already in the library');
					continue;
				}
				summary.unmatched += 1;
				summary.results.push({
					folder: group.folder,
					album: group.album,
					artist: group.artist,
					status: 'unmatched',
					reason: error.message
				});
				logger.warn(
					{ folder: group.folder, album: group.album, artist: group.artist, reason: error.message },
					'[MusicDiskScan] album not identified'
				);
				continue;
			}

			summary.failed += 1;
			summary.results.push({
				folder: group.folder,
				album: group.album,
				artist: group.artist,
				status: 'failed',
				reason: error instanceof Error ? error.message : String(error)
			});
			logger.error(
				{ folder: group.folder, err: error instanceof Error ? error.message : String(error) },
				'[MusicDiskScan] album import failed'
			);
		}
	}

	musicScanIssueService.record(options.rootFolderId, summary.results);
	return summary;
}

/**
 * "Re-process" for one unmatched music file: try to identify its album again.
 * Every file of an album is retried together, so only the first one does the
 * lookup; the rest are settled by it.
 */
export async function retryUnmatchedMusicFile(
	filePath: string,
	options: Omit<MusicScanOptions, 'rootPath'>
): Promise<{ albumId: string } | { reason: string }> {
	const folder = stepOutOfDiscFolder(path.dirname(filePath));
	const files = await collectAudioFiles(folder);
	const group = groupAudioFiles(files).find((candidate) =>
		candidate.files.some((file) => file.absolutePath === filePath)
	);
	if (!group) return { reason: 'no audio file found' };
	const pending = pendingFiles(group, trackedPaths(options.rootFolderId));
	if (pending.files[0]?.absolutePath !== filePath) return { reason: 'handled with its album' };
	if (isBeingCopied(group)) return { reason: 'being imported' };

	const scan = { ...options, rootPath: folder };
	if (!group.album) {
		await recordUnmatchedMusicFolder(pending, scan);
		return { reason: 'no album tag and the folder name has no album title' };
	}
	try {
		const { albumId } = await adoptFolder(group, pending, scan);
		return { albumId };
	} catch (error) {
		if (error instanceof UnmatchedAlbumError) await recordUnmatchedMusicFolder(pending, scan);
		return { reason: error instanceof Error ? error.message : String(error) };
	}
}
