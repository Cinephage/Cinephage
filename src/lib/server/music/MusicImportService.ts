import { createHash } from 'node:crypto';
import { createReadStream, promises as fs, constants } from 'node:fs';
import path from 'node:path';
import { and, desc, eq, inArray, isNull } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import {
	unmatchedFiles,
	albums,
	artists,
	downloadClients,
	downloadHistory,
	downloadQueue,
	mediaItems,
	rootFolders,
	trackFiles,
	tracks
} from '#lib/server/db/schema.js';
import { getDownloadClientManager } from '#lib/server/downloadClients/DownloadClientManager.js';
import { mapClientPathToLocal } from '#lib/server/downloadClients/monitoring/PathMapping.js';
import {
	getUnsafeRecoveryRoots,
	isSameOrDescendant
} from '#lib/server/downloadClients/monitoring/DownloadMonitorService.js';
import { createChildLogger } from '#lib/logging/index.js';
import { isAppError, NotFoundError, ValidationError } from '#lib/errors/index.js';
import { HELD_BACK_FILES_PHRASE } from '#lib/types/activity.js';
import { downloadMonitor } from '#lib/server/downloadClients/monitoring/index.js';
import {
	findTitleMoves,
	isAnotherSong,
	isPlaceholderTitle,
	matchFilesToTracks,
	type AudioFileRef,
	type TitleMove
} from './track-matching.js';
import {
	AUDIO_EXTENSIONS,
	DEBRID_STAGING_DIR,
	albumAudioSize,
	albumFolderFor,
	collectAudioFiles,
	groupAudioFiles,
	readAudioTags,
	type TaggedAudioFile
} from './audio-folder.js';
import { normalizeForMatch } from './track-matching.js';
import { musicStrmService } from './MusicStrmService.js';
import { sanitizeMusicSegment } from './paths.js';
import { musicAlbumFolder, musicTrackFileName } from './naming.js';
import { musicNamingInfo } from './naming-info.js';
import { namingSettingsService } from '#lib/server/library/naming/NamingSettingsService.js';
import type { NamingConfig } from '#lib/server/library/naming/NamingService.js';
import {
	createSymlinkImport,
	moveFile,
	transferFile
} from '#lib/server/downloadClients/import/FileTransfer.js';
import { publishImport } from '#lib/server/notifications/core/app-events.js';
import { getMediaBrowserNotifier } from '#lib/server/notifications/mediabrowser/MediaBrowserNotifier.js';
import { invalidateTrackStream } from './playback/resolver.js';
import { blocklistService } from '#lib/server/blocklist/BlocklistService.js';
import { musicScanIssueService } from './MusicScanIssueService.js';
import { isShortcut, musicFileService } from './MusicFileService.js';
import { musicProfileService } from './MusicProfileService.js';
import { musicFileTier } from './album-quality.js';
import { recordMusicImportFailure, resolveMusicImportFailures } from './music-reports.js';
import { libraryHasSong, skipsSongsAlreadyInLibrary } from './song-in-library.js';
import { removeUsenetSource, type ImportedCopy } from './usenet-source.js';
import { otherArtistInTags, refusesOtherArtistImports } from './tagged-other-artist.js';

const logger = createChildLogger({ module: 'MusicImportService', logDomain: 'imports' });

/** A tag can hold thousands of characters. */
const shortName = (name: string) => (name.length > 80 ? `${name.slice(0, 80)}...` : name);

export interface MusicImportedFile {
	relativePath: string;
	trackId: string | null;
	sizeBytes: number;
	format: string | null;
	bitrateKbps: number | null;
	bitDepth: number | null;
	sampleRateHz: number | null;
}

export interface MusicImportResult {
	albumId: string;
	status: 'imported' | 'failed';
	albumPath: string | null;
	filesImported: number;
	tracksMatched: number;
	unmatchedFiles: string[];
	/** Per-file detail for exactly what this call imported - history/Activity sizing and quality come from here, not a filename guess. */
	importedFiles: MusicImportedFile[];
	reason?: string;
}

interface PlannedFile {
	file: TaggedAudioFile;
	relativePath: string;
}

export interface MusicArtistImportResult {
	artistId: string;
	importedAlbums: MusicImportResult[];
	/** Subfolders whose album isn't already in the library, or that failed to import. */
	skippedFolders: string[];
}

async function hashOf(file: string): Promise<string> {
	const hash = createHash('sha256');
	for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
	return hash.digest('hex');
}

async function hasSameContent(a: string, b: string): Promise<boolean> {
	const [first, second] = await Promise.all([a, b].map((file) => fs.stat(file).catch(() => null)));
	if (!first || first.size !== second?.size) return false;
	return (await hashOf(a)) === (await hashOf(b));
}

/**
 * Music import.
 *
 * Deliberately separate from the video `ImportService`: that one resolves a movie
 * or a series and picks files per episode, while an album folder is one item with
 * a flat file list. Sharing the machinery would mean branching on kind inside
 * both. What the two do share is the outcome shape - files recorded, the parent
 * marked as having files, the queue row closed - so the monitor can treat the
 * result the same way.
 */
export class MusicImportService {
	/**
	 * Imports currently running, by queue id. The monitor can ask for the same
	 * download from more than one path in a single cycle (a completion event and
	 * the poll loop both fire), and a second copy of a 1 GB album is real work.
	 * An import a person starts from the album page counts as well.
	 */
	private readonly inFlight = new Set<string>();

	/** Import the completed download for an album, wherever the client put it. */
	async importFromQueue(queueId: string): Promise<MusicImportResult> {
		const queueRow = db.select().from(downloadQueue).where(eq(downloadQueue.id, queueId)).get();
		if (!queueRow?.mediaItemId) {
			throw new NotFoundError('Queued music download', queueId);
		}
		if (queueRow.status === 'imported') {
			return {
				albumId: '',
				status: 'imported',
				albumPath: queueRow.importedPath ?? null,
				filesImported: 0,
				tracksMatched: 0,
				unmatchedFiles: [],
				importedFiles: [],
				reason: 'already imported'
			};
		}
		if (this.inFlight.has(queueId)) {
			throw new ValidationError('This download is already being imported');
		}
		const albumRow = db
			.select({ id: albums.id })
			.from(albums)
			.where(eq(albums.mediaItemId, queueRow.mediaItemId))
			.get();
		if (!albumRow) throw new NotFoundError('Album for queue item', queueId);

		this.inFlight.add(queueId);
		try {
			const source = this.resolveLocalPath(queueRow);
			// A debrid staging folder is a throwaway copy: move out of it, then drop it
			const staged = queueRow.protocol === 'debrid';
			const result = await this.importDownload(albumRow.id, queueRow, source, {
				queueId,
				...(staged ? { importMode: 'move' as const } : {})
			});
			if (staged && source.includes(DEBRID_STAGING_DIR)) {
				await fs.rm(source, { recursive: true, force: true }).catch(() => undefined);
			}
			resolveMusicImportFailures(queueRow);
			return result;
		} catch (error) {
			recordMusicImportFailure(
				queueRow,
				queueRow.outputPath ?? queueRow.clientDownloadPath ?? undefined,
				error
			);
			// Every real failure terminates the queue row; only content failures
			// blocklist. A precondition (no path yet) never reaches here.
			if (!isAppError(error)) this.blocklistFailedRelease(albumRow.id, queueRow, error);
			await downloadMonitor.markFailed(
				queueRow.id,
				error instanceof Error ? error.message : String(error),
				{ terminalImport: true }
			);
			throw error;
		} finally {
			this.inFlight.delete(queueId);
		}
	}

	/**
	 * A failed album import is a release this album must not grab again. The
	 * video importer records the same way; without it a mislabelled torrent
	 * would be retried every search cycle.
	 */
	private blocklistFailedRelease(
		albumId: string,
		queueRow: typeof downloadQueue.$inferSelect,
		error: unknown
	): void {
		try {
			blocklistService.addToBlocklist(
				{
					title: queueRow.title,
					infoHash: queueRow.infoHash ?? undefined,
					indexerId: queueRow.indexerId ?? undefined,
					size: queueRow.size ?? undefined,
					protocol: queueRow.protocol ?? undefined
				},
				{
					albumId,
					reason: 'import_failed',
					message: error instanceof Error ? error.message : String(error)
				}
			);
		} catch (blocklistError) {
			logger.warn(
				{
					albumId,
					err: blocklistError instanceof Error ? blocklistError.message : String(blocklistError)
				},
				'[MusicImport] could not record the failed release in the blocklist'
			);
		}
	}

	/** Import the newest queued download for one album (how the UI asks). */
	async importFromQueueForAlbum(
		albumId: string,
		options: { dryRun?: boolean } = {}
	): Promise<MusicImportResult> {
		const albumRow = db
			.select({ mediaItemId: albums.mediaItemId })
			.from(albums)
			.where(eq(albums.id, albumId))
			.get();
		if (!albumRow?.mediaItemId) throw new NotFoundError('Album', albumId);

		const queueRow = db
			.select({ id: downloadQueue.id })
			.from(downloadQueue)
			.where(eq(downloadQueue.mediaItemId, albumRow.mediaItemId))
			.orderBy(desc(downloadQueue.addedAt))
			.get();
		if (!queueRow) throw new NotFoundError('Queued download for album', albumId);

		const row = db.select().from(downloadQueue).where(eq(downloadQueue.id, queueRow.id)).get();
		if (!row) throw new NotFoundError('Queued download for album', albumId);
		if (
			row.status !== 'completed' &&
			row.status !== 'seeding' &&
			row.status !== 'seeding-imported'
		) {
			throw new ValidationError('The download has not finished yet');
		}
		if (this.inFlight.has(row.id)) {
			throw new ValidationError('This download is already being imported');
		}

		this.inFlight.add(row.id);
		try {
			const result = await this.importDownload(albumId, row, this.resolveLocalPath(row), {
				queueId: queueRow.id,
				dryRun: options.dryRun
			});
			if (!options.dryRun) resolveMusicImportFailures(row);
			return result;
		} catch (error) {
			// A dry run only reports: the download stays as it was
			if (options.dryRun) throw error;
			recordMusicImportFailure(row, row.outputPath ?? row.clientDownloadPath ?? undefined, error);
			if (!isAppError(error)) this.blocklistFailedRelease(albumId, row, error);
			await downloadMonitor.markFailed(
				row.id,
				error instanceof Error ? error.message : String(error),
				{ terminalImport: true }
			);
			throw error;
		} finally {
			this.inFlight.delete(row.id);
		}
	}

	/**
	 * A download that is one file can be reported as that file: SABnzbd does so,
	 * and a torrent client for a single-file torrent. Only that file is read,
	 * because the folder around it can hold other downloads.
	 */
	private async importDownload(
		albumId: string,
		queueRow: typeof downloadQueue.$inferSelect,
		source: string,
		options: Parameters<MusicImportService['importFolder']>[2]
	): Promise<MusicImportResult> {
		const isFile = (await fs.stat(source).catch(() => null))?.isFile();
		const client = queueRow.downloadClientId
			? db
					.select()
					.from(downloadClients)
					.where(eq(downloadClients.id, queueRow.downloadClientId))
					.get()
			: undefined;
		// The stored path can be the first file of an aria2 torrent with more files.
		// Importing that alone would pass for the whole album.
		if (
			!isFile ||
			(client?.implementation === 'aria2' &&
				!(await this.liesInDownloadFolder(queueRow, client, source)))
		) {
			// One file is too little to judge by its tags, so only a folder is asked
			return this.importFolder(albumId, source, { ...options, refuseOtherArtist: true });
		}
		// The same files are left out as in a walk of a folder
		if ((await albumAudioSize(source)) === null) {
			throw new ValidationError(`No audio files found under ${source}`);
		}
		// SABnzbd names the one file after the job. "2 Example Boys - ..." is not track 2.
		const stem = path.basename(source, path.extname(source));
		const releaseNamed = [queueRow.title, path.basename(path.dirname(source))].includes(stem);
		return this.importFolder(albumId, path.dirname(source), {
			...options,
			onlyFilePath: source,
			releaseNamed
		});
	}

	/**
	 * The one file of an aria2 torrent lies directly in the folder aria2 was to
	 * download into: the client's download or category folder, or the one aria2
	 * names for this download. A torrent with more files has a folder of its own.
	 * That folder can have the name of the category, so aria2 is asked first.
	 */
	private async liesInDownloadFolder(
		queueRow: typeof downloadQueue.$inferSelect,
		client: typeof downloadClients.$inferSelect,
		file: string
	): Promise<boolean> {
		const isParent = (folder: string) => path.relative(folder, path.dirname(file)) === '';
		const instance = await getDownloadClientManager().getClientInstance(client.id);
		const download = await instance
			?.getDownload(queueRow.infoHash ?? queueRow.downloadId)
			.catch(() => null);
		if (download?.contentPath) {
			const content = this.mapClientPath(download.contentPath, client);
			// aria2 names a folder, and the file is one of those in it.
			if (path.relative(content, file) !== '' && isSameOrDescendant(file, content)) return false;
		}
		if (getUnsafeRecoveryRoots(client).some(isParent)) return true;
		return !!download?.savePath && isParent(this.mapClientPath(download.savePath, client));
	}

	/**
	 * Copy an album folder into the library and record its files.
	 *
	 * Copy rather than move: the download keeps seeding, which is what a torrent
	 * download is for. Existing destination files are skipped, so a retry does not
	 * duplicate work or overwrite an import someone already fixed up. A usenet
	 * download has no such use, so its folder is removed once all of it is here.
	 */
	async importFolder(
		albumId: string,
		sourceFolder: string,
		options: {
			queueId?: string;
			dryRun?: boolean;
			force?: boolean;
			onlyFilePath?: string;
			/** The name of that file is the release name, not a track's. */
			releaseNamed?: boolean;
			/** Forces the one file onlyFilePath scopes to onto this track id instead
			 *  of whatever matchFilesToTracks auto-matched; null links it to no
			 *  track (still imported, just not tracklist-linked). Undefined leaves
			 *  the auto-match alone. Only meaningful alongside onlyFilePath - the
			 *  review UI that sets this always operates on exactly one file. */
			trackIdOverride?: string | null;
			/** Every file goes to the track with its number, whatever its title names. */
			byNumber?: boolean;
			/** How files reach the library. Unset copies, which keeps a download
			 *  seeding; only the manual importer asks for anything else. */
			importMode?: 'move' | 'copy' | 'symlink';
			preferHardlink?: boolean;
			/** A finished download is checked against its tags, when that is switched
			 *  on. Unset where a person names the files. */
			refuseOtherArtist?: boolean;
		} = {}
	): Promise<MusicImportResult> {
		// The monitor can ask twice in one cycle, and a person can click import on
		// something already imported. Both are checked here as well as at the queue
		// entry point, because this is the function that does the copying.
		const queueRow = options.queueId
			? db
					.select({
						id: downloadQueue.id,
						title: downloadQueue.title,
						status: downloadQueue.status,
						protocol: downloadQueue.protocol,
						outputPath: downloadQueue.outputPath,
						downloadClientId: downloadQueue.downloadClientId,
						importedPath: downloadQueue.importedPath,
						isAutomatic: downloadQueue.isAutomatic,
						isUpgrade: downloadQueue.isUpgrade
					})
					.from(downloadQueue)
					.where(eq(downloadQueue.id, options.queueId))
					.get()
			: undefined;
		if (queueRow?.status === 'imported' && !options.force) {
			return {
				albumId,
				status: 'imported',
				albumPath: queueRow.importedPath ?? null,
				filesImported: 0,
				tracksMatched: 0,
				unmatchedFiles: [],
				importedFiles: [],
				reason: 'already imported'
			};
		}
		const row = db
			.select({ album: albums, artist: artists })
			.from(albums)
			.innerJoin(artists, eq(albums.artistId, artists.id))
			.where(eq(albums.id, albumId))
			.get();
		const album = row?.album;
		if (!row || !album) throw new NotFoundError('Album', albumId);

		if (!album.rootFolderId) {
			throw new ValidationError('The album has no root folder to import into');
		}
		const rootFolder = db
			.select({
				path: rootFolders.path,
				readOnly: rootFolders.readOnly,
				preserveSymlinks: rootFolders.preserveSymlinks
			})
			.from(rootFolders)
			.where(eq(rootFolders.id, album.rootFolderId))
			.get();
		if (!rootFolder) throw new ValidationError('The album root folder no longer exists');
		const replaces = Boolean(queueRow?.isUpgrade && album.hasFile && album.path);
		if (replaces && rootFolder.readOnly) {
			throw new ValidationError('Cannot replace files in a read-only folder');
		}

		const source = path.resolve(sourceFolder);
		const stats = await fs.stat(source).catch(() => null);
		if (!stats?.isDirectory()) throw new ValidationError(`Not a folder: ${sourceFolder}`);

		// A single picked track (the wizard's "import this one file" path, same
		// as a single TV episode file) reads only that file. Sibling tracks import
		// as their own jobs and may be moving out of this folder right now.
		const files = options.onlyFilePath
			? await this.readPickedFile(source, path.resolve(options.onlyFilePath))
			: await collectAudioFiles(source);
		if (files.length === 0) throw new ValidationError(`No audio files found under ${sourceFolder}`);
		if (options.refuseOtherArtist && refusesOtherArtistImports()) {
			const other = await otherArtistInTags(albumId, row.artist, files);
			// Not an app error: the release is at fault and goes on the blocklist
			if (other) {
				throw new Error(
					`The files are tagged as another artist: "${shortName(other)}", ` +
						`expected "${shortName(row.artist.name)}". ` +
						// "import" in the text makes a retry import these files again
						'If this is wrong, set refuseOtherArtistImports to false (PATCH /api/music/settings) and retry the import.'
				);
			}
		}

		// Anchor the album at its own folder, never at the root the caller walked in
		// at. A scene release nests its tracks one folder down ("Artist - Album
		// (Year)/Album/track.flac"), and a path relative to the release both drops
		// that folder inside the album - a media server reads the extra level as an
		// artist of its own - and stops the files matching their tracklist, because
		// the matcher works on the path it is given.
		const albumSourceFolder = albumFolderFor(files);
		const anchored = files.map((file) => ({
			...file,
			relativePath: path.relative(albumSourceFolder, file.absolutePath)
		}));

		const { matches, unmatched, trackIdByPath, moved } = await this.matchFiles(albumId, anchored, {
			releaseNamed: options.releaseNamed,
			// The import page starts one import per file of a folder.
			byNumber: options.byNumber || (options.onlyFilePath !== undefined && !options.queueId)
		});

		// The review UI's "fix a mismatch" control: always targets the one file
		// onlyFilePath already scoped this call to, so there's exactly one key
		// to replace in the auto-match map.
		if (options.trackIdOverride !== undefined && anchored.length === 1) {
			trackIdByPath.set(anchored[0].relativePath, options.trackIdOverride);
		}

		let planned = anchored
			.map((file) => ({ file, relativePath: this.sanitizeRelativePath(file.relativePath) }))
			// Belt and braces: a file outside the album's folder belongs to something
			// else in the release, and copying it in would nest it under a `..`.
			.filter(({ relativePath }) => relativePath !== '' && !relativePath.startsWith('..'));

		const config = namingSettingsService.getConfigSync();
		// An album that already has a folder in this root keeps it, so a format
		// change never splits one album across two folders. An upgrade goes where
		// the album already lives, wherever that is.
		const existingFolder =
			album.path && (replaces || !path.relative(rootFolder.path, album.path).startsWith('..'))
				? album.path
				: null;
		const destinationFolder =
			existingFolder ??
			path.join(rootFolder.path, musicAlbumFolder(musicNamingInfo(album, row.artist), config));

		await this.applyTrackNames(row, planned, trackIdByPath, destinationFolder, config, replaces);
		if (moved > 0 && (await this.hasNameClash(planned, destinationFolder, replaces))) {
			return this.importFolder(albumId, sourceFolder, { ...options, byNumber: true });
		}

		// Where that is switched on: nobody picked this release, so a second copy of
		// a song the album has is not wanted. What a person picked is imported whole.
		// An album that moves to another folder with this import leaves its files
		// behind. What is left out of a debrid download is deleted with its staging
		// folder, and its release cannot be picked again while its row exists.
		const offered = planned.length;
		if (
			queueRow?.isAutomatic &&
			!queueRow.isUpgrade &&
			queueRow.protocol !== 'debrid' &&
			existingFolder &&
			skipsSongsAlreadyInLibrary()
		) {
			planned = await this.withoutSongsInLibrary(
				albumId,
				{ root: rootFolder.path, folder: existingFolder },
				planned,
				trackIdByPath
			);
		}
		const leftOut = offered - planned.length;
		const leftOutNote =
			leftOut > 0
				? `Imported ${planned.length} of ${offered} audio files; left out ${leftOut} the library already has in the same or a better quality`
				: undefined;

		if (options.dryRun) {
			return {
				albumId,
				status: 'imported',
				reason: leftOutNote,
				albumPath: destinationFolder,
				filesImported: planned.length,
				tracksMatched: matches.length,
				unmatchedFiles: unmatched.map((file) => file.fileName),
				importedFiles: this.toImportedFiles(planned, trackIdByPath)
			};
		}

		await fs.mkdir(destinationFolder, { recursive: true });

		const copies: ImportedCopy[] = [];
		let placed = planned;
		if (replaces) {
			placed = await this.replaceFiles(
				albumId,
				destinationFolder,
				planned,
				trackIdByPath,
				album.mediaItemId
			);
			for (const { file, relativePath } of placed) {
				const target = path.join(destinationFolder, relativePath);
				copies.push({ source: file.absolutePath, target, existed: false });
			}
		} else {
			for (const { file, relativePath } of planned) {
				const target = path.join(destinationFolder, relativePath);
				await fs.mkdir(path.dirname(target), { recursive: true });
				const existed = await this.placeFile(file.absolutePath, target, {
					...options,
					preserveSymlinks: rootFolder.preserveSymlinks ?? false
				});
				copies.push({ source: file.absolutePath, target, existed });
			}
			await this.indexFiles(albumId, destinationFolder, planned, trackIdByPath, album.mediaItemId);
		}
		if (options.queueId) {
			db.update(downloadQueue)
				.set({
					status: 'imported',
					importedPath: destinationFolder,
					importedAt: new Date().toISOString()
				})
				.where(eq(downloadQueue.id, options.queueId))
				.run();
			this.recordImportedHistory(
				options.queueId,
				destinationFolder,
				leftOutNote ? { note: leftOutNote, nothingAdded: planned.length === 0 } : undefined
			);
			await downloadMonitor.announceImported(options.queueId);
		}

		logger.info(
			{
				albumId,
				files: copies.length,
				matched: matches.length,
				unmatched: unmatched.length,
				leftOut,
				destinationFolder
			},
			'[MusicImport] album imported'
		);

		if (queueRow) await removeUsenetSource(queueRow, source, copies);

		return {
			albumId,
			status: 'imported',
			reason: leftOutNote,
			albumPath: destinationFolder,
			filesImported: copies.length,
			tracksMatched: matches.length,
			unmatchedFiles: unmatched.map((file) => file.fileName),
			importedFiles: this.toImportedFiles(placed, trackIdByPath)
		};
	}

	private async readPickedFile(source: string, picked: string): Promise<TaggedAudioFile[]> {
		const stats = await fs.stat(picked).catch(() => null);
		if (path.relative(source, picked).startsWith('..') || !stats?.isFile()) {
			throw new ValidationError(`Selected file not found under ${source}`);
		}
		const name = path.basename(picked);
		return [await readAudioTags(picked, path.relative(source, picked), name, stats.size)];
	}

	/**
	 * Point each planned file at its templated name. A file keeps its source name
	 * when it has no track to be named after, when another file in this import
	 * already claimed the name, or when the library holds it under either name
	 * with a different size (never treat a different file as already imported).
	 */
	private async applyTrackNames(
		row: { album: typeof albums.$inferSelect; artist: typeof artists.$inferSelect },
		planned: Array<{ file: TaggedAudioFile; relativePath: string }>,
		trackIdByPath: Map<string, string | null>,
		destinationFolder: string,
		config: NamingConfig,
		/** An upgrade removes the old file first and numbers any clash itself. */
		replacing = false
	): Promise<void> {
		const albumTracks = db.select().from(tracks).where(eq(tracks.albumId, row.album.id)).all();
		const trackById = new Map(albumTracks.map((track) => [track.id, track]));
		const multiDisc = albumTracks.some((track) => (track.discNumber ?? 1) > 1);
		const sizeAt = async (relativePath: string) =>
			(await fs.stat(path.join(destinationFolder, relativePath)).catch(() => null))?.size;
		const claimed = new Set<string>();

		for (const item of planned) {
			const track = trackById.get(trackIdByPath.get(item.file.relativePath) ?? '');
			if (!track) continue;
			const name = musicTrackFileName(
				musicNamingInfo(row.album, row.artist, track, { multiDisc, file: item.file }),
				path.extname(item.relativePath),
				config
			);
			if (!name) continue;
			const renamed = path.join(path.dirname(item.relativePath), name);
			if (claimed.has(renamed)) continue;
			if (!replacing) {
				// Imported before under its source name: leave it, don't add a copy.
				if ((await sizeAt(item.relativePath)) === item.file.sizeBytes) continue;
				const taken = await sizeAt(renamed);
				if (taken !== undefined && taken !== item.file.sizeBytes) continue;
			}
			claimed.add(renamed);
			item.relativePath = renamed;
		}
	}

	/**
	 * Whether a planned file has the name of another one, of this import or in
	 * `folder`. Only one of the two would be in the library afterwards.
	 */
	private async hasNameClash(
		planned: PlannedFile[],
		folder: string,
		replaces: boolean
	): Promise<boolean> {
		const names = new Set(planned.map(({ relativePath }) => relativePath.toLowerCase()));
		if (names.size < planned.length) return true;
		for (const { file, relativePath } of planned) {
			// An upgrade numbers a name that is taken, but it takes that of a broken link.
			const name = replaces ? await this.freeName(folder, relativePath) : relativePath;
			const target = path.join(folder, name);
			const isTaken = (await fs.lstat(target).catch(() => null)) !== null;
			if (isTaken && !(await hasSameContent(target, file.absolutePath))) return true;
		}
		return false;
	}

	/**
	 * An existing target means an earlier import placed it; it is left alone.
	 * Returns whether that was the case.
	 */
	private async placeFile(
		source: string,
		target: string,
		options: {
			importMode?: 'move' | 'copy' | 'symlink';
			preferHardlink?: boolean;
			preserveSymlinks?: boolean;
		}
	): Promise<boolean> {
		if (await fs.lstat(target).catch(() => null)) return true;

		const result =
			options.importMode === 'move'
				? await moveFile(source, target)
				: options.importMode === 'symlink'
					? await createSymlinkImport(source, target)
					: options.preferHardlink || options.preserveSymlinks
						? await transferFile(
								source,
								target,
								Boolean(options.preferHardlink),
								options.preserveSymlinks
							)
						: null;
		if (result) {
			if (!result.success) throw new ValidationError(result.error ?? `Could not place ${target}`);
			return false;
		}

		try {
			await fs.copyFile(source, target, constants.COPYFILE_EXCL);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
			return true;
		}
		return false;
	}

	/**
	 * The planned files without those that would only put a second copy of a song
	 * beside the one the album has. A file that an earlier attempt placed under
	 * its planned name stays: importing it adds nothing, and the clean-up of the
	 * download has to know that it is there.
	 */
	private async withoutSongsInLibrary(
		albumId: string,
		library: { root: string; folder: string },
		planned: PlannedFile[],
		trackIdByPath: Map<string, string | null>
	): Promise<PlannedFile[]> {
		const albumTracks = db
			.select({ id: tracks.id, title: tracks.title })
			.from(tracks)
			.where(eq(tracks.albumId, albumId))
			.all();
		const profile = musicProfileService.resolveForAlbum(albumId);
		const wanted: PlannedFile[] = [];
		for (const item of planned) {
			const trackId = trackIdByPath.get(item.file.relativePath);
			const placed = await fs.stat(path.join(library.folder, item.relativePath)).catch(() => null);
			const hasSong =
				trackId &&
				placed?.size !== item.file.sizeBytes &&
				(await libraryHasSong(item.file, trackId, albumTracks, library, profile));
			if (!hasSong) wanted.push(item);
		}
		return wanted;
	}

	/**
	 * Put the better files of an upgrade in place of the ones they replace.
	 *
	 * Decided per track from what the files contain, not from the release name: a
	 * track is replaced only by a file on a better rung, and one the release does
	 * not have keeps its file, as does one the release has another song for. The
	 * rung of a file that cannot be read comes from its name alone, so it replaces
	 * nothing. A release that improves nothing is an import failure, so it lands on
	 * the blocklist instead of being grabbed again.
	 *
	 * Everything is copied beside the album first. A full disk or a lost network
	 * share then costs the download, never the files that were there.
	 */
	private async replaceFiles(
		albumId: string,
		folder: string,
		planned: PlannedFile[],
		trackIdByPath: Map<string, string | null>,
		mediaItemId: string | null
	): Promise<PlannedFile[]> {
		const profile = musicProfileService.resolveForAlbum(albumId);
		const present = db.select().from(trackFiles).where(eq(trackFiles.albumId, albumId)).all();

		const replacements: Array<PlannedFile & { replaced: typeof present; staged: string }> = [];
		let otherSongs = 0;
		let unreadable = 0;
		for (const { file, relativePath } of planned) {
			const trackId = trackIdByPath.get(file.relativePath);
			if (!trackId) continue;
			const replaced = present.filter((row) => row.trackId === trackId);
			const best = Math.min(...replaced.map((row) => musicFileTier(profile, row)));
			if (musicFileTier(profile, file) >= best) continue;
			// A stream shortcut holds no audio of the user's to keep.
			if (file.unreadable && replaced.some((row) => !isShortcut(row.relativePath))) {
				logger.warn(
					{ albumId, trackId, file: file.fileName },
					'[MusicImport] kept a library file, the better one could not be read'
				);
				unreadable++;
			} else if (await this.replacesAnotherSong(file, trackId, folder, replaced)) otherSongs++;
			else replacements.push({ file, relativePath, replaced, staged: '' });
		}
		if (replacements.length === 0) {
			const heldBack = [
				...(otherSongs > 0 ? ['are other songs than the files they would replace'] : []),
				...(unreadable > 0 ? ['could not be read'] : [])
			];
			throw new Error(
				heldBack.length > 0
					? `The ${HELD_BACK_FILES_PHRASE} ${heldBack.join(' or ')}`
					: 'The release is not better than the files the album already has'
			);
		}

		const placed: PlannedFile[] = [];
		try {
			for (const item of replacements) {
				const target = path.join(folder, item.relativePath);
				await fs.mkdir(path.dirname(target), { recursive: true });
				item.staged = `${target}.upgrade`;
				await fs.copyFile(item.file.absolutePath, item.staged);
			}

			for (const { file, relativePath, replaced, staged } of replacements) {
				for (const row of replaced) await musicFileService.removeFile(row.id);
				const free = await this.freeName(folder, relativePath);
				await fs.rename(staged, path.join(folder, free));
				placed.push({ file, relativePath: free });
			}
		} finally {
			for (const { staged } of replacements) if (staged) await fs.rm(staged, { force: true });
			// Also when a later file failed: these ones are in place of the old ones.
			if (placed.length > 0) {
				const placedPaths = new Set(placed.map(({ file }) => file.relativePath));
				await this.indexFiles(
					albumId,
					folder,
					placed,
					new Map([...trackIdByPath].filter(([relativePath]) => placedPaths.has(relativePath))),
					mediaItemId
				);
			}
		}
		return placed;
	}

	/**
	 * Whether one of a track's files is another song than `file`. A match can rest
	 * on the number alone, and a single or another edition has numbers of its own.
	 * The files in the library may have been linked that way too, so each is asked
	 * for its own title; the track's stands in where a file has none. A download
	 * without a title in its tags says nothing: its name is no reliable title.
	 */
	private async replacesAnotherSong(
		file: TaggedAudioFile,
		trackId: string,
		folder: string,
		replaced: Array<typeof trackFiles.$inferSelect>
	): Promise<boolean> {
		if (!file.title || isPlaceholderTitle(file.title)) return false;

		const track = db
			.select({ title: tracks.title })
			.from(tracks)
			.where(eq(tracks.id, trackId))
			.get();
		for (const { albumId, relativePath } of replaced) {
			// A stream shortcut holds no audio of the user's to keep.
			if (isShortcut(relativePath)) continue;
			const title = await this.songOf(path.join(folder, relativePath), track?.title);
			if (isAnotherSong(file.title, title)) {
				logger.info(
					{ albumId, trackId, libraryTitle: title, releaseTitle: file.title },
					'[MusicImport] kept a library file, the release has another song for its track'
				);
				return true;
			}
		}
		return false;
	}

	/** What a library file says it is; the title of its track where it says nothing. */
	private async songOf(file: string, trackTitle: string | undefined): Promise<string> {
		const { title } = await readAudioTags(file, file, path.basename(file), 0);
		return (isPlaceholderTitle(title) ? trackTitle : title) ?? '';
	}

	/** `relativePath`, numbered when another track's file already has that name. */
	private async freeName(folder: string, relativePath: string): Promise<string> {
		const extension = path.extname(relativePath);
		const base = relativePath.slice(0, relativePath.length - extension.length);
		for (let copy = 1; ; copy++) {
			const candidate = copy === 1 ? relativePath : `${base} (${copy})${extension}`;
			const taken = await fs.access(path.join(folder, candidate)).then(
				() => true,
				() => false
			);
			if (!taken) return candidate;
		}
	}

	/**
	 * Adopt audio that is already inside a library folder.
	 *
	 * The download path copies files into place; a library scan must not, or
	 * every scanned album would exist twice under the same root. What happens
	 * after placement is shared, so an adopted album is indistinguishable from
	 * a downloaded one: same track links, same `has_file`, same folder path.
	 */
	async adoptFolder(
		albumId: string,
		folder: string,
		/** The root the folder sits in. An album with no files yet moves to it,
		 *  otherwise the next scan would not recognise these files as tracked. */
		options: { rootFolderId?: string | null; only?: Set<string> } = {}
	): Promise<MusicImportResult> {
		const album = db
			.select({
				id: albums.id,
				mediaItemId: albums.mediaItemId,
				path: albums.path,
				hasFile: albums.hasFile
			})
			.from(albums)
			.where(eq(albums.id, albumId))
			.get();
		if (!album) throw new NotFoundError('Album', albumId);

		const source = path.resolve(folder);
		const stats = await fs.stat(source).catch(() => null);
		if (!stats?.isDirectory()) throw new ValidationError(`Not a folder: ${folder}`);

		const found = await collectAudioFiles(source);
		const files = options.only
			? found.filter((file) => options.only!.has(file.absolutePath))
			: found;
		if (files.length === 0) throw new ValidationError(`No audio files found under ${folder}`);

		const { matches, unmatched, trackIdByPath } = await this.matchFiles(albumId, files);
		await this.indexFiles(
			albumId,
			source,
			files.map((file) => ({ file, relativePath: file.relativePath })),
			trackIdByPath,
			album.mediaItemId
		);
		if (options.rootFolderId && (!album.hasFile || album.path === source)) {
			db.update(albums)
				.set({ rootFolderId: options.rootFolderId })
				.where(eq(albums.id, albumId))
				.run();
		}

		logger.info(
			{ albumId, files: files.length, matched: matches.length, folder: source },
			'[MusicImport] album adopted from disk'
		);

		return {
			albumId,
			status: 'imported',
			albumPath: source,
			filesImported: files.length,
			tracksMatched: matches.length,
			unmatchedFiles: unmatched.map((file) => file.fileName),
			importedFiles: this.toImportedFiles(
				files.map((file) => ({ file, relativePath: file.relativePath })),
				trackIdByPath
			)
		};
	}

	/**
	 * `adoptFolder` for a single file: record it where it is. An album lives in
	 * one folder, so with `allowMove` a file from elsewhere is moved into it.
	 */
	async adoptFile(
		albumId: string,
		filePath: string,
		options: {
			rootFolderId?: string | null;
			track?: { discNumber: number; trackNumber: number };
			allowMove?: boolean;
		} = {}
	): Promise<MusicImportResult> {
		const album = db.select().from(albums).where(eq(albums.id, albumId)).get();
		if (!album) throw new NotFoundError('Album', albumId);

		// Looked up before anything moves, so a wrong pick changes nothing.
		const chosen = options.track
			? db
					.select({ id: tracks.id })
					.from(tracks)
					.where(
						and(
							eq(tracks.albumId, albumId),
							eq(tracks.discNumber, options.track.discNumber),
							eq(tracks.trackNumber, options.track.trackNumber)
						)
					)
					.get()
			: undefined;
		if (options.track && !chosen) {
			throw new ValidationError('That track is not on this album');
		}

		let picked = path.resolve(filePath);
		let inAlbumFolder = Boolean(album.path) && !path.relative(album.path!, picked).startsWith('..');
		if (album.hasFile && album.path && !inAlbumFolder) {
			if (!options.allowMove) {
				throw new ValidationError(`This album is already in the library at ${album.path}`);
			}
			picked = await this.moveIntoAlbum(picked, album.path, options.rootFolderId);
			inAlbumFolder = true;
		}
		// Keep the album's own folder when the file sits in it; otherwise the
		// file's folder is the album's, stepping out of a disc folder.
		const [probe] = await this.readPickedFile(path.dirname(picked), picked);
		const folder = inAlbumFolder ? album.path! : albumFolderFor([probe]);
		const files = await this.readPickedFile(folder, picked);

		const { matches, unmatched, trackIdByPath } = await this.matchFiles(albumId, files, {
			byNumber: true
		});
		if (chosen) trackIdByPath.set(files[0].relativePath, chosen.id);
		const planned = files.map((file) => ({ file, relativePath: file.relativePath }));
		await this.indexFiles(albumId, folder, planned, trackIdByPath, album.mediaItemId);
		if (options.rootFolderId && !album.hasFile) {
			db.update(albums)
				.set({ rootFolderId: options.rootFolderId })
				.where(eq(albums.id, albumId))
				.run();
		}

		return {
			albumId,
			status: 'imported',
			albumPath: folder,
			filesImported: files.length,
			tracksMatched: chosen ? 1 : matches.length,
			unmatchedFiles: chosen ? [] : unmatched.map((file) => file.fileName),
			importedFiles: this.toImportedFiles(planned, trackIdByPath)
		};
	}

	private async moveIntoAlbum(
		source: string,
		albumPath: string,
		sourceRootFolderId: string | null | undefined
	): Promise<string> {
		const sourceRoot = sourceRootFolderId
			? db.select().from(rootFolders).where(eq(rootFolders.id, sourceRootFolderId)).get()
			: undefined;
		if (sourceRoot?.readOnly) {
			throw new ValidationError('Cannot move files out of a read-only folder');
		}
		const target = path.join(albumPath, path.basename(source));
		if (await fs.stat(target).catch(() => null)) {
			throw new ValidationError(`A file with this name is already in ${albumPath}`);
		}
		const moved = await moveFile(source, target);
		if (!moved.success) throw new ValidationError(moved.error ?? 'Could not move the file');
		return target;
	}

	/**
	 * Import every album under an artist's folder in one pass - the manual
	 * importer's artist-level entry point.
	 *
	 * Deliberately a loop over `importFolder`, not a second copy of its logic:
	 * grouping decides which subfolder is which album, `importFolder` still
	 * does the actual copy/match/index for each one. A subfolder whose album
	 * isn't already in the library is reported, not created - adding an album
	 * is its own flow (MusicBrainz search, monitoring choices), not something
	 * a folder-picker should do on the importer's behalf.
	 */
	async importFolderForArtist(
		artistId: string,
		sourceFolder: string,
		options: {
			importMode?: 'move' | 'copy' | 'symlink';
			preferHardlink?: boolean;
			/** Record the files where they are (library folders) instead of importing them. */
			adoptInto?: { rootFolderId: string | null };
		} = {}
	): Promise<MusicArtistImportResult> {
		const artist = db
			.select({ id: artists.id })
			.from(artists)
			.where(eq(artists.id, artistId))
			.get();
		if (!artist) throw new NotFoundError('Artist', artistId);

		const source = path.resolve(sourceFolder);
		const stats = await fs.stat(source).catch(() => null);
		if (!stats?.isDirectory()) throw new ValidationError(`Not a folder: ${sourceFolder}`);

		const files = await collectAudioFiles(source);
		if (files.length === 0) throw new ValidationError(`No audio files found under ${sourceFolder}`);

		const artistAlbums = db
			.select({ id: albums.id, title: albums.title })
			.from(albums)
			.where(eq(albums.artistId, artistId))
			.all();

		const imported: MusicImportResult[] = [];
		const skippedFolders: string[] = [];

		for (const folder of groupAudioFiles(files)) {
			const albumName = folder.album ?? path.basename(folder.folder);
			const albumKey = normalizeForMatch(albumName);
			const matchedAlbum = artistAlbums.find(
				(album) => normalizeForMatch(album.title) === albumKey
			);

			if (!matchedAlbum) {
				skippedFolders.push(folder.folder);
				continue;
			}

			try {
				imported.push(
					options.adoptInto
						? await this.adoptFolder(matchedAlbum.id, folder.folder, options.adoptInto)
						: await this.importFolder(matchedAlbum.id, folder.folder, options)
				);
			} catch (error) {
				logger.warn(
					{
						artistId,
						albumId: matchedAlbum.id,
						folder: folder.folder,
						error: error instanceof Error ? error.message : String(error)
					},
					'[MusicImport] Skipping album folder that failed to import'
				);
				skippedFolders.push(folder.folder);
			}
		}

		logger.info(
			{ artistId, imported: imported.length, skipped: skippedFolders.length, folder: source },
			'[MusicImport] artist folder imported'
		);

		return { artistId, importedAlbums: imported, skippedFolders };
	}

	/** The same per-file detail `indexFiles` writes to `trackFiles`, shaped for callers (history/Activity) that need it without a round trip to the DB. */
	private toImportedFiles(
		files: Array<{ file: TaggedAudioFile; relativePath: string }>,
		trackIdByPath: Map<string, string | null>
	): MusicImportedFile[] {
		return files.map(({ file, relativePath }) => ({
			relativePath,
			trackId: trackIdByPath.get(file.relativePath) ?? null,
			sizeBytes: file.sizeBytes,
			format: file.format,
			bitrateKbps: file.bitrateKbps,
			bitDepth: file.bitDepth,
			sampleRateHz: file.sampleRateHz
		}));
	}

	/** Match a folder's files to the album's tracklist, once for both entry paths. */
	private async matchFiles(
		albumId: string,
		files: TaggedAudioFile[],
		options: {
			releaseNamed?: boolean;
			/** No title moves. For one file of a folder: what the others are is not known. */
			byNumber?: boolean;
		} = {}
	) {
		const albumTracks = db
			.select({
				id: tracks.id,
				discNumber: tracks.discNumber,
				trackNumber: tracks.trackNumber,
				title: tracks.title,
				duration: tracks.duration
			})
			.from(tracks)
			.where(eq(tracks.albumId, albumId))
			.all();

		// `fileName` carries the relative path here: it is the unique key across
		// disc folders, and a bare name can repeat between them.
		const refs: AudioFileRef[] = files.map((file) => ({
			discNumber: file.discNumber,
			trackNumber: file.trackNumber,
			title: file.title,
			fileName: file.relativePath,
			releaseNamed: options.releaseNamed,
			// Without a length no title moves a file, and what cannot be read has none.
			duration: file.unreadable ? null : file.durationSeconds
		}));
		const { matches, unmatched } = matchFilesToTracks(refs, albumTracks);
		let moved = 0;
		for (const move of options.byNumber ? [] : findTitleMoves(refs, albumTracks, matches)) {
			const { file, named } = move;
			const source = files[refs.indexOf(file)].absolutePath;
			if (!(await this.libraryAllows(albumId, source, move))) continue;
			const match = matches.find((other) => other.file === file);
			if (match) match.trackId = named.id;
			else {
				matches.push({ file, trackId: named.id });
				unmatched.splice(unmatched.indexOf(file), 1);
			}
			moved++;
		}
		const trackIdByPath = new Map<string, string | null>(
			matches.map((match) => [match.file.fileName, match.trackId])
		);
		return { matches, unmatched, trackIdByPath, moved };
	}

	/**
	 * Whether a file may go to the track its title names. That track must have no
	 * file, unless this very one is there from an earlier import. And the track
	 * with its number must not hold the same song: that file was matched by the
	 * number too, and a better one replaces it there.
	 */
	private async libraryAllows(
		albumId: string,
		source: string,
		{ file, numbered, named }: TitleMove
	): Promise<boolean> {
		const present = db
			.select({ trackId: trackFiles.trackId, name: trackFiles.relativePath, folder: albums.path })
			.from(trackFiles)
			.innerJoin(albums, eq(trackFiles.albumId, albums.id))
			.where(eq(trackFiles.albumId, albumId))
			.all()
			.map(({ trackId, name, folder }) => ({
				trackId,
				libraryFile: path.join(folder ?? '', name)
			}));
		for (const { libraryFile } of present.filter(({ trackId }) => trackId === numbered?.id)) {
			const song = await this.songOf(libraryFile, numbered?.title);
			if (!isAnotherSong(file.title ?? '', song)) return false;
		}
		const onNamed = present.filter(({ trackId }) => trackId === named.id);
		for (const { libraryFile } of onNamed) {
			if (await hasSameContent(libraryFile, source)) return true;
		}
		return onNamed.length === 0;
	}

	/**
	 * Record files against an album and mark it owned. Shared by copy-import and
	 * adopt; the only difference between them is whether bytes moved first.
	 */
	private async indexFiles(
		albumId: string,
		folder: string,
		files: PlannedFile[],
		trackIdByPath: Map<string, string | null>,
		mediaItemId: string | null
	): Promise<void> {
		const previousTrackIds = new Set<string>();
		for (const { file, relativePath } of files) {
			// The upsert overwrites the row's track, so it is read first.
			const previous = db
				.select({ trackId: trackFiles.trackId })
				.from(trackFiles)
				.where(and(eq(trackFiles.albumId, albumId), eq(trackFiles.relativePath, relativePath)))
				.get();
			if (previous?.trackId) previousTrackIds.add(previous.trackId);
			const values = {
				albumId,
				trackId: trackIdByPath.get(file.relativePath) ?? null,
				relativePath,
				sizeBytes: file.sizeBytes,
				format: file.format,
				bitrateKbps: file.bitrateKbps,
				bitDepth: file.bitDepth,
				sampleRateHz: file.sampleRateHz,
				channels: file.channels,
				duration: file.durationSeconds
			};
			db.insert(trackFiles)
				.values(values)
				.onConflictDoUpdate({ target: [trackFiles.albumId, trackFiles.relativePath], set: values })
				.run();
		}

		// Only tracks a file actually matched are owned. Marking the whole
		// album made an 8-of-12 folder look complete, kept stale rows alive in
		// reconcileTracklist and stopped the missing search from retrying.
		const matchedIds = [...new Set(trackIdByPath.values())].filter(
			(id): id is string => id !== null
		);
		if (matchedIds.length > 0) {
			db.update(tracks).set({ hasFile: true }).where(inArray(tracks.id, matchedIds)).run();
		}
		db.update(albums)
			.set({ path: folder, hasFile: true, streamSource: null })
			.where(eq(albums.id, albumId))
			.run();

		// Whatever is indexed now is no longer waiting on the Unmatched page.
		db.delete(unmatchedFiles)
			.where(
				inArray(unmatchedFiles.path, [
					folder,
					...files.map(({ relativePath }) => path.join(folder, relativePath))
				])
			)
			.run();
		musicScanIssueService.resolveFolder(folder);
		for (const id of matchedIds) invalidateTrackStream(id);
		getMediaBrowserNotifier().queueUpdate(folder, 'Created', 'import');

		// The album is owned now: stream shortcuts left beside the real files
		// would make the media server show every track twice.
		await musicStrmService.removeShortcutsInFolder(folder, albumId);
		// A track whose file row went to another track, or to none, is not
		// downloaded unless another row still points to it. Read after the
		// shortcuts above are gone, their rows with them.
		for (const trackId of previousTrackIds) {
			const left = db
				.select({ id: trackFiles.id })
				.from(trackFiles)
				.where(eq(trackFiles.trackId, trackId))
				.get();
			if (!left) db.update(tracks).set({ hasFile: false }).where(eq(tracks.id, trackId)).run();
		}
		if (mediaItemId) {
			db.update(mediaItems).set({ path: folder }).where(eq(mediaItems.id, mediaItemId)).run();
		}
	}

	/**
	 * A finished album import is a history event like any movie import. The
	 * queue row is the source (title, client, protocol, size); `media_item_id`
	 * is what lets Activity name the album after the queue row is gone.
	 */
	private recordImportedHistory(
		queueId: string,
		importedPath: string,
		/** Why files of the download are not in the library. */
		leftOut?: { note: string; nothingAdded: boolean }
	): void {
		const row = db.select().from(downloadQueue).where(eq(downloadQueue.id, queueId)).get();
		if (!row?.mediaItemId) return;

		const existing = db
			.select({ id: downloadHistory.id })
			.from(downloadHistory)
			.where(
				and(
					eq(downloadHistory.mediaItemId, row.mediaItemId),
					eq(downloadHistory.title, row.title),
					eq(downloadHistory.status, 'imported'),
					// A note is about one download, not an earlier one of the release, and an
					// entry with a note does not say that all of it was imported later.
					leftOut
						? eq(downloadHistory.grabbedAt, row.addedAt ?? '')
						: isNull(downloadHistory.statusReason)
				)
			)
			.get();
		if (existing) return;

		let downloadTimeSeconds: number | undefined;
		if (row.startedAt && row.completedAt) {
			const start = new Date(row.startedAt).getTime();
			const end = new Date(row.completedAt).getTime();
			downloadTimeSeconds = Math.max(0, Math.floor((end - start) / 1000));
		}

		const album = db
			.select({ id: albums.id })
			.from(albums)
			.where(eq(albums.mediaItemId, row.mediaItemId))
			.get();
		if (album && !leftOut?.nothingAdded) {
			publishImport({
				mediaType: 'album',
				mediaId: album.id,
				releaseName: row.title,
				quality: null,
				note: leftOut?.note
			});
		}

		db.insert(downloadHistory)
			.values({
				downloadClientId: row.downloadClientId,
				downloadClientName: null,
				downloadId: row.downloadId,
				infoHash: row.infoHash,
				title: row.title,
				indexerId: row.indexerId,
				indexerName: row.indexerName,
				protocol: row.protocol,
				mediaItemId: row.mediaItemId,
				status: 'imported',
				statusReason: leftOut?.note,
				isUpgrade: row.isUpgrade,
				grabReason: row.grabReason,
				size: row.size,
				downloadTimeSeconds,
				finalRatio: row.ratio,
				quality: row.quality,
				releaseGroup: row.releaseGroup,
				importedPath,
				transferMode: row.transferMode,
				grabbedAt: row.addedAt,
				completedAt: row.completedAt,
				importedAt: new Date().toISOString()
			})
			.run();
	}

	/**
	 * Where the files actually are on this host.
	 *
	 * A queue row carries two paths: `outputPath`, already resolved by the monitor,
	 * and `clientDownloadPath`, which is the *client's* view and means nothing here.
	 * Falling back to the client's mapping covers a row the monitor has not touched
	 * yet - the first live import failed precisely because it read the raw client
	 * path.
	 *
	 * An import takes every audio file below its folder, so a folder that many
	 * downloads share - a root of the client, one of its category folders, or
	 * anything above them - is refused, as ImportService refuses it (#532).
	 */
	private resolveLocalPath(row: typeof downloadQueue.$inferSelect): string {
		const client = row.downloadClientId
			? db.select().from(downloadClients).where(eq(downloadClients.id, row.downloadClientId)).get()
			: null;
		const source = row.outputPath || this.mapClientPath(row.clientDownloadPath, client);
		if (client && getUnsafeRecoveryRoots(client).some((root) => isSameOrDescendant(root, source))) {
			throw new ValidationError(
				`Cannot import from ${source}: it is not a folder of this download but one that several downloads share`
			);
		}
		return source;
	}

	/** Whether an import of this queue row is running right now. */
	isImporting(queueId: string): boolean {
		return this.inFlight.has(queueId);
	}

	private mapClientPath(
		clientPath: string | null,
		client: typeof downloadClients.$inferSelect | null | undefined
	): string {
		if (!clientPath) throw new ValidationError('The queue item has no path to import from');
		if (!client) return clientPath;

		return mapClientPathToLocal(
			clientPath,
			client.downloadPathLocal,
			client.downloadPathRemote,
			client.tempPathLocal,
			client.tempPathRemote
		);
	}

	/** Path-safe segment: no separators, no leading dots, no trailing spaces. */
	private sanitize(value: string): string {
		return sanitizeMusicSegment(value);
	}

	/** The same, segment by segment, so a disc subfolder survives. */
	private sanitizeRelativePath(relativePath: string): string {
		return relativePath
			.split(path.sep)
			.map((segment) => {
				const extension = path.extname(segment);
				// A folder can contain a dot ("Mr. Robot"); only a real audio
				// extension is treated as one.
				if (!AUDIO_EXTENSIONS.has(extension.toLowerCase())) return this.sanitize(segment);
				const base = this.sanitize(path.basename(segment, extension));
				return `${base}${extension.toLowerCase()}`;
			})
			.join(path.sep);
	}
}

export const musicImportService = new MusicImportService();

/**
 * Item kinds the music importer owns. The `kind` column on `media_items` names
 * the *shape* of the item (an album, later a book), not the media kind, so this
 * is a set and not a single literal - and it is the only place that mapping
 * lives.
 */
const MUSIC_ITEM_KINDS: ReadonlySet<string> = new Set(['album']);

/** Whether a spine item belongs to the music importer. */
export function isMusicMediaItem(mediaItemId: string): boolean {
	const row = db
		.select({ kind: mediaItems.kind })
		.from(mediaItems)
		.where(eq(mediaItems.id, mediaItemId))
		.get();
	return row ? MUSIC_ITEM_KINDS.has(row.kind) : false;
}
