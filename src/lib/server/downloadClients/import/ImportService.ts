/**
 * Import Service
 *
 * Handles importing completed downloads into the media library.
 * - Detects video files in download folder
 * - Hardlinks/copies to appropriate library folder
 * - Creates database records for imported files
 * - Handles upgrades (replaces existing lower-quality files)
 */

import { EventEmitter } from 'events';
import { stat } from 'fs/promises';
import { join, basename, dirname, extname, parse, relative, resolve, sep } from 'path';
import { randomUUID } from 'node:crypto';
import { db } from '#lib/server/db/index.js';
import { eventBuffer } from '#lib/server/sse/EventBuffer.js';
import {
	downloadQueue,
	downloadHistory,
	movies,
	movieFiles,
	series,
	seasons,
	episodes,
	episodeFiles,
	rootFolders,
	downloadClients,
	importOperations,
	unmatchedFiles
} from '#lib/server/db/schema.js';
import { eq, and, or, ne, inArray, gte, exists, isNotNull } from 'drizzle-orm';
import { downloadMonitor } from '../monitoring/DownloadMonitorService';
import { resolveMovieMultiQuality } from '#lib/server/quality/movie-buckets.js';
import { computeMovieReplacement, computeEpisodeReplacement } from './replacement.js';
import { arrivedSinceGrab, isOwnLeftover, HELD_BACK } from './newer-library-file.js';
import {
	findUnmonitoredEpisodes,
	keepsUnmonitoredFiles,
	RETRY_WHEN_MONITORED
} from './unmonitored-episodes.js';
import { checkEpisodeUpgrade } from './episode-upgrade.js';
import { normalizeFilename } from '#lib/server/library/duplicates/DuplicateDetectionService.js';
import { contentAlreadyPresent } from '#lib/server/library/content-identity.js';
import { resolveSeasonYear } from '#lib/server/library/naming/season-year.js';
import { blocklistService } from '#lib/server/blocklist/BlocklistService.js';
import type { HdrFormat, Resolution } from '#lib/server/indexers/parser/types.js';
import {
	hdrFormatsFromLabel,
	isHdrFormat,
	sortHdrFormats
} from '#lib/server/indexers/parser/types.js';
import {
	transferFileWithMode,
	findVideoFiles,
	ensureDirectory,
	fileExists,
	hasSufficientDiskSpace,
	removeEmptyDirectories,
	moveToRecycleBin,
	deletePhysicalFile,
	copyExtraFiles,
	isRootFolderAvailable,
	ImportMode,
	type TransferResult,
	type TransferMode
} from './FileTransfer';
import { getDownloadClientManager } from '../DownloadClientManager';
import { joinCategoryPath } from '../core/client-utils.js';
import {
	interruptedRecoveryMessage,
	isImportRecoveryEnabled
} from '../monitoring/import-recovery.js';
import { mapClientPathToLocalWithResult } from '../monitoring/PathMapping.js';
import { ARCHIVE_ONLY_IMPORT_ERROR, containsArchives } from './archive-content.js';
import { libraryFileIsThere, libraryFileProblem } from './library-file-on-disk.js';
import { unlink, rm, rmdir, writeFile } from 'fs/promises';
import { unlinkSync } from 'node:fs';
import { ReleaseParser } from '#lib/server/indexers/parser/ReleaseParser.js';
import { mediaInfoService, MediaInfoService } from '#lib/server/library/media-info.js';
import { acquisitionService } from '#lib/server/acquisition/AcquisitionService.js';
import { probeLibraryFile } from '#lib/server/library/probe-library-file.js';
import {
	findLostAudio,
	findMislabelledAudio,
	recalculateMovieShortfall,
	recalculateShortfallForEpisode,
	type AudioLoss
} from '#lib/server/languages/language-shortfall.js';
import { isSamePath, relativeWithin } from '#lib/server/filesystem/path-within.js';
import { getLanguageName } from '#lib/shared/languages.js';
import {
	NamingService,
	releaseToNamingInfo,
	type MediaNamingInfo
} from '#lib/server/library/naming/NamingService.js';
import { namingSettingsService } from '#lib/server/library/naming/NamingSettingsService.js';
import { movieVersionFileName } from '#lib/server/library/naming/version-file-name.js';
import { resolveAudioLanguages } from '#lib/server/library/naming/preview-metadata.js';
import { resolveLocalizedTitlesForFormats } from '#lib/server/library/naming/localization.js';
import { createChildLogger, runWithLogContext } from '#lib/logging/index.js';
import { formatBytes } from '#lib/utils/format.js';
import { refreshEpisodeCounts } from '#lib/server/library/episode-counts.js';
import {
	recordImportFailure,
	resolveImportFailures,
	type ImportFailureReason,
	type ImportFailureStage
} from './import-failures.js';
import { classifyImportCandidate } from './import-candidate.js';
import {
	findDisc,
	findFaultWithoutCandidates,
	hasOnlyJunk,
	hasOnlyOtherEpisodes,
	isDiscStructure,
	isDownloadAllThere,
	isMainVideoBesideDisc,
	listDiscFiles,
	listDownloadedFiles,
	RELEASE_FAULT_MESSAGES,
	type DownloadedFile,
	type ReleaseFault
} from './release-fault.js';
import { DANGEROUS_EXTENSIONS, DOWNLOAD, EXECUTABLE_EXTENSIONS } from '#lib/config/constants.js';
import { AUDIO_KEPT_PHRASE, AUDIO_KEPT_PHRASE_PLURAL } from '#lib/types/activity.js';
import { ImportWorker, workerManager } from '#lib/server/workers/index.js';
import { monitoringScheduler } from '#lib/server/monitoring/MonitoringScheduler.js';
import {
	BY_PRODUCTS,
	jobFolderOf,
	listContents,
	whyShared,
	type FolderContents
} from '#lib/server/music/usenet-source.js';
import { getFileManagementSettings } from '#lib/server/settings/file-management.js';
import { searchSubtitlesForNewMedia } from '#lib/server/subtitles/services/SubtitleImportService.js';
import { deleteSubtitlesOfRemovedVideo } from '#lib/server/subtitles/removed-video-subtitles.js';
import { libraryMediaEvents } from '#lib/server/library/LibraryMediaEvents.js';
import { getMediaBrowserNotifier } from '#lib/server/notifications/mediabrowser/index.js';
import { notifyMovieDownload, notifySeriesDownload } from '#lib/server/arr/notifications.js';
import { publishImport } from '#lib/server/notifications/core/app-events.js';
import { getSidecarSettings } from '#lib/server/library/sidecar/sidecarSettings.js';
import {
	buildMovieNfo,
	buildSeriesNfo,
	buildSeasonNfo,
	buildEpisodeNfo,
	nfoPathFor
} from '#lib/server/library/sidecar/NfoGenerator.js';
import {
	downloadSidecarImage,
	shouldWriteSidecar,
	tmdbImageUrl,
	movieArtworkPaths,
	seriesArtworkPaths,
	seasonArtworkPath,
	folderOf
} from '#lib/server/library/sidecar/SidecarImageService.js';
import { getMediaParseStem } from '#lib/server/library/media-utils.js';
import {
	matchEpisodesForIdentifiers,
	resolveEpisodeIdentifierWithFallback as resolveEpisodeIdentifierWithFallbackShared,
	type ResolvedTvEpisodeIdentifier
} from '#lib/server/library/tv-episode-resolver.js';
import { matchSpecialEpisodeByTitle } from '#lib/server/library/episode-title-matcher.js';
import { parseRelease } from '#lib/server/indexers/parser/ReleaseParser.js';
import { isImportedQueueStatus, type QueueStatus } from '#lib/types/queue.js';

const logger = createChildLogger({ logDomain: 'imports' as const });

/**
 * Surface a silent hardlink->copy fallback on the job's Activity log.
 *
 * transferFile() already warns at the file-log level (FileTransfer.ts), but
 * that's invisible from the Activity page; a copy instead of a hardlink
 * duplicates the file's full size on disk, so it needs to reach the same
 * place the user is already watching (GitHub #597).
 */
function warnIfHardlinkFellBackToCopy(
	worker: ImportWorker,
	transferResult: TransferResult,
	preferHardlink: boolean | undefined,
	sourcePath: string,
	destPath: string
): void {
	if (transferResult.mode !== 'copy' || !(preferHardlink ?? true)) return;

	worker.log(
		'warn',
		`Copied instead of hardlinked: ${basename(sourcePath)} (hardlink requested but unavailable on this filesystem; duplicates ${formatBytes(transferResult.sizeBytes ?? 0)} of disk space)`,
		{
			sourceDir: dirname(sourcePath),
			destDir: dirname(destPath),
			sizeBytes: transferResult.sizeBytes
		}
	);
}

/**
 * The path as the library already records it, when a row names the same file
 * with other separators or, on Windows, another case. Compared as plain text the
 * two would differ, and replacing the "old" row would delete the new file.
 */
function recordedSpelling(files: { relativePath: string }[], relativePath: string): string {
	return (
		files.find((file) => isSamePath(file.relativePath, relativePath))?.relativePath ?? relativePath
	);
}

/**
 * Last step of the content-identity guard (#598): of the library rows that
 * match the download, the first whose file is really on disk.
 *
 * The match is made on database rows alone, and a row can outlive its file
 * (deleted outside the app, not scanned since). A skipped transfer is
 * reported as an import, after which the download may be removed: the usenet
 * source folder by this service, a finished torrent by its client. Skipping
 * for a row without a file would leave nothing in the library and can cost
 * the only copy. So a match that cannot be confirmed is no duplicate, and the
 * caller transfers normally.
 */
async function firstMatchOnDisk<
	T extends { id: string; relativePath: string; size: number | null }
>(
	matches: T[],
	libraryFolder: string,
	worker: ImportWorker,
	logContext: Record<string, unknown>
): Promise<T | undefined> {
	for (const match of matches) {
		const path = join(libraryFolder, match.relativePath);
		const problem = await libraryFileProblem(path, match.size);
		if (!problem) return match;

		logger.warn(
			{ ...logContext, existingFileId: match.id, path, recordedSize: match.size, problem },
			'Not skipping transfer - matching library file not confirmed on disk (#598)'
		);
		worker.log(
			'warn',
			`Library entry ${basename(path)} not confirmed on disk (${problem}) - importing normally`
		);
	}
	return undefined;
}

/**
 * Import result for a single file
 */
export interface ImportResult {
	success: boolean;
	sourcePath: string;
	destPath?: string;
	fileId?: string;
	error?: string;
	wasUpgrade?: boolean;
	replacedFileId?: string;
	replacedFileIds?: string[]; // For upgrades that delete multiple old files
	/** Episode ids this imported file covers (used for per-acquisition retirement). */
	episodeIds?: string[];
	sceneName?: string;
	releaseGroup?: string;
	quality?: {
		resolution?: string;
		source?: string;
		codec?: string;
		hdr?: string;
		/** Every detected HDR format, best-first (#640). */
		hdrFormats?: string[];
	};
	/** How the file reached its destination (hardlink/copy/move/symlink). */
	transferMode?: TransferMode;
	/**
	 * The file lacks a wanted audio language that the library file has. On a
	 * failed result this is why the file was refused.
	 */
	audioLoss?: AudioLoss;
	/** What the probe found in a refused file, evidence for the pack verdict. */
	refusedMediaInfo?: ProbedMediaInfo;
	/** The file names an episode, but the library has none it could be. */
	unmatchedEpisode?: boolean;
	/** The file cannot be tied to a library episode; not a transfer failure. */
	noMatchingEpisode?: boolean;
	/** Left alone: the library got a newer file, see arrivedSinceGrab(). */
	heldBack?: boolean;
	/** Left alone: its episodes are not monitored and each of them has a file. */
	notMonitored?: boolean;
	/** Left alone: no better than the library file, see checkEpisodeUpgrade(). */
	notUpgrade?: boolean;
	/** Left alone although one of its episodes would gain. */
	keptGain?: boolean;
}

/** A fault of the release, and the files that prove it. */
interface ProvenFault {
	fault: ReleaseFault;
	files: DownloadedFile[];
}

type ProbedMediaInfo = (typeof movieFiles.$inferSelect)['mediaInfo'];
type ImportNotification = Parameters<typeof publishImport>[0];

/** Notifications about the files of one download, sent when it is done. */
interface ImportNotifications {
	files: ImportNotification[];
	/** The history reason of the download. */
	note?: string;
}

/** A release whose title claims an audio language that its files lack. */
interface MislabelVerdict {
	/** The text for the history entry. */
	message: string;
	/** Search for another release right away. */
	searchAgain: boolean;
}

/** What became of the search for another release. */
interface Retry {
	/** The text for the history entry. */
	message: string;
	/** Call it when the queue item has reached its final state. */
	start?: () => void;
}

/**
 * Import job result
 */
export interface ImportJobResult {
	success: boolean;
	queueItemId: string;
	importedFiles: ImportResult[];
	failedFiles: ImportResult[];
	totalSize: number;
	error?: string;
	failureStage?: ImportFailureStage;
	failureReason?: ImportFailureReason;
	dangerousFiles?: Array<{ path: string; extension: string }>;
	/** The files are not there yet: the import comes back, nothing failed. */
	deferred?: true;
}

/** What the configuration of a download client says about its folders. */
interface ClientFolders {
	downloadPathLocal?: string | null;
	tempPathLocal?: string | null;
	movieCategory?: string | null;
	tvCategory?: string | null;
	categoryMap?: Record<string, string> | null;
}

interface ImportableFileOptions {
	allowStrmSmall?: boolean;
	preferNonStrm?: boolean;
	/** The download is for episodes and not for a movie. */
	isSeries?: boolean;
	/** Tells the film from a clip when a disc lies next to it. */
	releaseTitle?: string;
	minimumFreeSpaceGb?: number;
	deleteEmptyFolders?: boolean;
	recycleEnabled?: boolean;
	extraFileExtensions?: string[];
	preferHardlink?: boolean;
	preservePermissions?: boolean;
	chmodFile?: string;
	effectiveImportMode?: ImportMode;
	/** The name the client reports for the job, if it was asked. */
	jobName?: string;
}

/**
 * Result of scanning for dangerous/executable files in a download
 * Following Radarr's DownloadedMovieImportService pattern
 * @see https://github.com/Radarr/Radarr/blob/develop/src/NzbDrone.Core/MediaFiles/DownloadedMovieImportService.cs
 */
interface DangerousFileResult {
	hasDangerousFiles: boolean;
	dangerousFiles: Array<{ path: string; extension: string; reason: 'dangerous' | 'executable' }>;
}

/**
 * Import retry configuration
 */
const MAX_IMPORT_ATTEMPTS = 10;
const IMPORT_RETRY_DELAY_MS = 30_000; // 30 seconds between retries

/**
 * Pending import info for retry tracking
 */
interface PendingImportInfo {
	attempts: number;
	lastAttempt: number;
	reason: string;
}

/**
 * Import request result
 */
export type ImportRequestResult =
	| { status: 'queued' }
	| { status: 'already_importing' }
	| { status: 'already_imported' }
	| { status: 'pending_retry'; reason: string }
	| { status: 'failed'; reason: string };

/**
 * Import Service
 *
 * Central service for importing completed downloads into the media library.
 * All import requests should go through this service to ensure proper
 * deduplication and sequential processing.
 */
export class ImportService extends EventEmitter {
	private static instance: ImportService | null = null;

	/**
	 * Auto-blocklist duration (hours) for an automatic acquisition whose files
	 * delivered none of the episodes it was grabbed for (#653). The release
	 * can never satisfy that scope, but a bounded TTL self-heals if episode
	 * metadata was subsequently renumbered or corrected.
	 */
	private static readonly UNDELIVERED_SCOPE_BLOCKLIST_HOURS = 24 * 30;

	/**
	 * Auto-blocklist duration (hours) for an automatic acquisition whose import
	 * exhausted all retry attempts. Import failures are often environmental
	 * (path mapping, permissions, disk space) rather than release-specific, so
	 * this self-heals faster than the undelivered-scope blocklist above: the
	 * goal is to break the re-grab loop, not to ban the release long-term.
	 */
	private static readonly IMPORT_FAILURE_BLOCKLIST_HOURS = 24 * 7;

	/**
	 * Auto-blocklist duration (hours) for an automatic acquisition whose title
	 * promised a wanted audio language its files do not have. Same reasoning as
	 * the undelivered scope: the release cannot deliver, but a bounded TTL
	 * self-heals when a corrected upload reuses the title.
	 */
	private static readonly MISLABELLED_AUDIO_BLOCKLIST_HOURS =
		ImportService.UNDELIVERED_SCOPE_BLOCKLIST_HOURS;
	private parser: ReleaseParser;
	private isProcessing = false;
	private processingQueue: string[] = [];

	// Pending imports that need retry (e.g., SABnzbd path not ready yet)
	private pendingImports: Map<string, PendingImportInfo> = new Map();

	// Timer for retrying pending imports
	private retryTimer: ReturnType<typeof setInterval> | null = null;

	private constructor() {
		super();
		this.parser = new ReleaseParser();
	}

	private isAlreadyImportedStatus(status: QueueStatus | string | null | undefined): boolean {
		return status === 'imported' || status === 'seeding-imported';
	}

	static getInstance(): ImportService {
		if (!ImportService.instance) {
			ImportService.instance = new ImportService();
		}
		return ImportService.instance;
	}

	/** Reset the singleton instance (for testing) */
	static resetInstance(): void {
		if (ImportService.instance) {
			ImportService.instance.stop();
		}
		ImportService.instance = null;
	}

	/**
	 * Start the import service
	 * Sets up retry timer and checks for pending imports from previous runs.
	 */
	start(): void {
		logger.info('Starting import service');

		// Start retry timer for pending imports (e.g., SABnzbd path not ready)
		if (!this.retryTimer) {
			this.retryTimer = setInterval(() => {
				this.retryPendingImports().catch((err) => {
					logger.warn(
						{
							error: err instanceof Error ? err.message : String(err)
						},
						'Error retrying pending imports'
					);
				});
			}, IMPORT_RETRY_DELAY_MS);
		}

		// Check for any completed items that weren't imported (from previous runs)
		this.checkPendingImports().catch((err) => {
			logger.error({ err }, 'Failed to look for imports left from the previous run');
		});

		// Reconcile the import-operations journal (migration 149): finish or
		// flag interrupted imports so recovery is deterministic, never
		// inferred from queue percentages.
		this.reconcileImportOperations();
	}

	/**
	 * Deterministic recovery for interrupted imports:
	 *  - 'registered' with pending old files: retirement never completed -
	 *    retry each once; rows whose physical deletion fails stay (kept on
	 *    purpose) and the operation is flagged recovery_required. A row added
	 *    after the operation was journalled has been taken over by a later
	 *    import: it is left alone and the operation notes why.
	 *  - 'staged' (file transferred, never registered): nothing to
	 *    compensate deterministically - flagged for reports; the unregistered
	 *    destination file is left for DiskScan to reconcile.
	 */
	private reconcileImportOperations(): void {
		const unfinished = db
			.select()
			.from(importOperations)
			.where(inArray(importOperations.status, ['staged', 'registered']))
			.all();

		for (const op of unfinished) {
			try {
				if (op.status === 'registered' && (op.pendingOldFileIds ?? []).length > 0) {
					// Stale-plan guard: only retire when the replacement row this
					// journal recorded still exists. A later import/scanner may
					// have replaced it - retiring against a stale plan could
					// delete the last remaining copy.
					if (op.newFileId && !this.importOperationReplacementExists(op)) {
						db.update(importOperations)
							.set({
								status: 'recovery_required',
								error: 'replacement file no longer exists; retirement skipped to avoid data loss',
								updatedAt: new Date().toISOString()
							})
							.where(eq(importOperations.id, op.id))
							.run();
						logger.warn(
							{ operationId: op.id, newFileId: op.newFileId },
							'[ImportService] Import journal replacement missing - retirement skipped'
						);
						continue;
					}

					const isEpisode = op.mediaType === 'episode';
					const stillPending: string[] = [];
					const replacedSince: string[] = [];
					// A later import of the same path reuses the row and renews
					// dateAdded. Without a readable date on both sides the row is
					// retired as planned.
					const journalledAt = Date.parse(op.createdAt);
					const isReplacedSince = (dateAdded: string | null) =>
						Date.parse(dateAdded ?? '') > journalledAt;
					for (const fileId of op.pendingOldFileIds ?? []) {
						if (isEpisode) {
							const row = db
								.select({
									id: episodeFiles.id,
									seriesId: episodeFiles.seriesId,
									dateAdded: episodeFiles.dateAdded
								})
								.from(episodeFiles)
								.where(eq(episodeFiles.id, fileId))
								.limit(1)
								.all()[0];
							if (!row) continue; // already retired
							if (isReplacedSince(row.dateAdded)) {
								replacedSince.push(fileId);
								continue;
							}
							const retired = this.retireEpisodeFileNow(fileId, row.seriesId);
							if (!retired) stillPending.push(fileId);
						} else {
							const row = db
								.select({
									id: movieFiles.id,
									movieId: movieFiles.movieId,
									dateAdded: movieFiles.dateAdded
								})
								.from(movieFiles)
								.where(eq(movieFiles.id, fileId))
								.limit(1)
								.all()[0];
							if (!row) continue; // already retired
							if (isReplacedSince(row.dateAdded)) {
								replacedSince.push(fileId);
								continue;
							}
							const retired = this.retireMovieFileNow(fileId, row.movieId);
							if (!retired) stillPending.push(fileId);
						}
					}

					db.update(importOperations)
						.set({
							status: stillPending.length > 0 ? 'recovery_required' : 'completed',
							failedOldFileIds: stillPending.length > 0 ? stillPending : null,
							error:
								replacedSince.length > 0
									? `retirement skipped, row replaced since: ${replacedSince.join(', ')}`
									: null,
							completedAt: new Date().toISOString(),
							updatedAt: new Date().toISOString()
						})
						.where(eq(importOperations.id, op.id))
						.run();

					if (replacedSince.length > 0) {
						logger.warn(
							{ operationId: op.id, fileIds: replacedSince },
							'[ImportService] Import journal retirement skipped - file replaced since'
						);
					}

					logger.info(
						{
							operationId: op.id,
							resolved:
								(op.pendingOldFileIds ?? []).length - stillPending.length - replacedSince.length
						},
						'[ImportService] Completed interrupted retirement from journal'
					);
					continue;
				}

				// 'staged' or 'registered' without pending retires: surface for reports.
				db.update(importOperations)
					.set({
						status: 'recovery_required',
						error: 'interrupted before deterministic recovery was possible',
						updatedAt: new Date().toISOString()
					})
					.where(eq(importOperations.id, op.id))
					.run();
			} catch (err) {
				logger.warn(
					{ operationId: op.id, err },
					'[ImportService] Failed to reconcile import operation'
				);
			}
		}
	}

	/** Whether the journal's recorded replacement row still exists. */
	private importOperationReplacementExists(op: typeof importOperations.$inferSelect): boolean {
		if (!op.newFileId) return true;
		if (op.mediaType === 'episode') {
			return (
				db
					.select({ id: episodeFiles.id })
					.from(episodeFiles)
					.where(eq(episodeFiles.id, op.newFileId))
					.limit(1)
					.all().length > 0
			);
		}
		return (
			db
				.select({ id: movieFiles.id })
				.from(movieFiles)
				.where(eq(movieFiles.id, op.newFileId))
				.limit(1)
				.all().length > 0
		);
	}

	/** Synchronous best-effort episode-file retirement used by journal recovery. */
	private retireEpisodeFileNow(fileId: string, seriesId: string): boolean {
		const row = db.select().from(episodeFiles).where(eq(episodeFiles.id, fileId)).limit(1).all()[0];
		if (!row) return true;

		const show = db
			.select({ path: series.path, rootFolderId: series.rootFolderId })
			.from(series)
			.where(eq(series.id, seriesId))
			.limit(1)
			.all()[0];
		if (!show?.rootFolderId) return false;

		const folder = db
			.select({ path: rootFolders.path })
			.from(rootFolders)
			.where(eq(rootFolders.id, show.rootFolderId))
			.limit(1)
			.all()[0];
		if (!folder) return false;

		const fullPath = join(folder.path, show.path, row.relativePath);
		try {
			unlinkSync(fullPath);
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
				logger.warn(
					{ fileId, path: fullPath, err },
					'[ImportService] Journal recovery could not delete old episode file - row kept'
				);
				return false;
			}
		}
		db.delete(episodeFiles).where(eq(episodeFiles.id, fileId)).run();
		logger.info(
			{ fileId, path: fullPath },
			'[ImportService] Journal recovery retired old episode file'
		);
		return true;
	}

	/** Synchronous best-effort movie-file retirement used by journal recovery. */
	private retireMovieFileNow(fileId: string, movieId: string): boolean {
		const row = db.select().from(movieFiles).where(eq(movieFiles.id, fileId)).limit(1).all()[0];
		if (!row) return true;
		const movie = db.select().from(movies).where(eq(movies.id, movieId)).limit(1).all()[0];
		if (!movie?.rootFolderId) return false;
		const folder = db
			.select({ path: rootFolders.path })
			.from(rootFolders)
			.where(eq(rootFolders.id, movie.rootFolderId))
			.limit(1)
			.all()[0];
		if (!folder) return false;

		const fullPath = join(folder.path, movie.path, row.relativePath);
		try {
			unlinkSync(fullPath);
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
				logger.warn(
					{ fileId, path: fullPath, err },
					'[ImportService] Journal recovery could not delete old file - row kept'
				);
				return false;
			}
		}
		db.delete(movieFiles).where(eq(movieFiles.id, fileId)).run();
		logger.info({ fileId, path: fullPath }, '[ImportService] Journal recovery retired old file');
		return true;
	}

	/**
	 * Stop the import service
	 */
	stop(): void {
		if (this.retryTimer) {
			clearInterval(this.retryTimer);
			this.retryTimer = null;
		}
		this.pendingImports.clear();
		this.processingQueue = [];
		logger.info('Stopped import service');
	}

	/**
	 * Check for downloads that completed but weren't imported
	 * This handles:
	 * - Usenet items with 'completed' status
	 * - Torrent items with 'paused' or 'seeding' status and 100% progress
	 *   (qBittorrent goes downloading -> seeding -> paused, never 'completed')
	 */
	private async checkPendingImports(): Promise<void> {
		// Older polls could overwrite Imported with the client's Completed status.
		// Match the exact grab because a later attempt can reuse a download ID.
		const reconciled = await db
			.update(downloadQueue)
			.set({ status: 'imported', errorMessage: null })
			.where(
				and(
					eq(downloadQueue.protocol, 'usenet'),
					eq(downloadQueue.status, 'completed'),
					eq(downloadQueue.importFailed, false),
					isNotNull(downloadQueue.importedAt),
					exists(
						db
							.select({ id: downloadHistory.id })
							.from(downloadHistory)
							.where(
								and(
									eq(downloadHistory.status, 'imported'),
									eq(downloadHistory.downloadClientId, downloadQueue.downloadClientId),
									eq(downloadHistory.downloadId, downloadQueue.downloadId),
									eq(downloadHistory.grabbedAt, downloadQueue.addedAt)
								)
							)
					)
				)
			);
		if (reconciled.changes > 0) {
			logger.info({ count: reconciled.changes }, 'Restored imported Usenet queue entries');
		}

		// Find items that should have been imported:
		// 1. Status is 'completed' (usenet)
		// 2. Status is 'paused' or 'seeding' with progress >= 99% (torrents)
		const pendingItems = await db
			.select()
			.from(downloadQueue)
			.where(
				or(
					eq(downloadQueue.status, 'completed'),
					and(
						inArray(downloadQueue.status, ['paused', 'seeding']),
						gte(downloadQueue.progress, '0.99')
					)
				)
			);

		for (const item of pendingItems) {
			// Skip if no media linkage (can't import without knowing the target)
			if (!item.movieId && !item.seriesId) {
				continue;
			}
			// Skip if no output path
			if (!item.outputPath) {
				continue;
			}

			logger.info(
				{
					id: item.id,
					title: item.title,
					status: item.status,
					progress: item.progress
				},
				'Found pending import from previous run'
			);
			this.queueImport(item.id);
		}
	}

	/**
	 * Queue an import job (internal - skips validation)
	 */
	queueImport(queueItemId: string): void {
		if (!this.processingQueue.includes(queueItemId)) {
			this.processingQueue.push(queueItemId);
			this.processNext();
		}
	}

	/**
	 * Request an import for a completed download.
	 * This is the PRIMARY entry point for triggering imports from outside.
	 *
	 * Validates the download is ready for import (has valid path, not already
	 * importing, etc.) and either queues it or marks it for retry.
	 *
	 * @param queueItemId - ID of the queue item to import
	 * @returns Result indicating what action was taken
	 */
	async requestImport(queueItemId: string): Promise<ImportRequestResult> {
		// Check if already in processing queue
		if (this.processingQueue.includes(queueItemId)) {
			logger.debug({ queueItemId }, 'Import already queued');
			return { status: 'already_importing' };
		}

		// Get queue item from database
		const [queueItem] = await db
			.select()
			.from(downloadQueue)
			.where(eq(downloadQueue.id, queueItemId))
			.limit(1);

		if (!queueItem) {
			return { status: 'failed', reason: 'Queue item not found' };
		}

		// Don't import if already importing/imported
		if (queueItem.status === 'importing') {
			return { status: 'already_importing' };
		}
		if (this.isAlreadyImportedStatus(queueItem.status)) {
			this.pendingImports.delete(queueItemId);
			logger.debug(
				{
					queueItemId,
					status: queueItem.status
				},
				'Skipping import request for already imported item'
			);
			return { status: 'already_imported' };
		}

		// Need output path to import
		if (!queueItem.outputPath) {
			await this.trackPendingImport(queueItemId, 'No output path');
			return { status: 'pending_retry', reason: 'No output path available' };
		}

		// Validate outputPath is not just the base download directory
		// SABnzbd queue items return empty paths initially, which map to just the base directory
		// This check prevents scanning the entire download folder
		const manager = getDownloadClientManager();
		const clients = await manager.getEnabledClients();
		const client = clients.find((c) => c.client.id === queueItem.downloadClientId);

		if (client?.client.downloadPathLocal) {
			const basePath = client.client.downloadPathLocal.replace(/\/+$/, '');
			const outputPath = queueItem.outputPath.replace(/\/+$/, '');

			// If outputPath equals the base path (or is shorter), it's invalid
			if (outputPath === basePath || outputPath.length <= basePath.length) {
				await this.trackPendingImport(queueItemId, 'Invalid path - waiting for download client');
				return { status: 'pending_retry', reason: 'Path not ready yet' };
			}
		}

		// Defence in depth for #532: the download and temp roots and their
		// per-category staging roots are never a single download's import
		// source. Importing from one would scan (and move) every other
		// download under it.
		if (client && this.isRootLevelImportPath(queueItem.outputPath, client.client)) {
			await this.trackPendingImport(queueItemId, 'Invalid path - waiting for download client');
			return { status: 'pending_retry', reason: 'Path not ready yet' };
		}

		// Path is valid, clear from pending and queue the import
		this.pendingImports.delete(queueItemId);

		logger.info(
			{
				queueId: queueItemId,
				title: queueItem.title,
				outputPath: queueItem.outputPath
			},
			'Queueing import for completed download'
		);

		this.queueImport(queueItemId);
		return { status: 'queued' };
	}

	/**
	 * True when the import path is a download-client root or one of its
	 * per-category staging roots - directories shared by many downloads that
	 * must never be treated as one download's import source (#532).
	 */
	private isRootLevelImportPath(outputPath: string, clientConfig: ClientFolders): boolean {
		const target = resolve(outputPath.replace(/\/+$/, ''));
		return this.getClientRoots(clientConfig).some(
			(root) => resolve(root.replace(/\/+$/, '')) === target
		);
	}

	/** The configured download and temp folder of a client and their category folders. */
	private getClientRoots(clientConfig: ClientFolders): string[] {
		const roots: string[] = [];
		for (const base of [clientConfig.downloadPathLocal, clientConfig.tempPathLocal]) {
			if (!base) continue;
			roots.push(base);
			for (const category of [
				clientConfig.movieCategory,
				clientConfig.tvCategory,
				clientConfig.categoryMap?.music
			]) {
				if (!category) continue;
				const joined = joinCategoryPath(base, category);
				if (joined) roots.push(joined);
			}
		}
		return roots;
	}

	/**
	 * Whether a completed download is still inside the window where its files
	 * may legitimately not be on disk yet (seedbox sync, slow network mount).
	 */
	private async stillWaitingForFiles(row: {
		completedAt?: string | null;
		addedAt?: string | null;
	}): Promise<boolean> {
		const { importGraceMinutes } = await getFileManagementSettings();
		if (importGraceMinutes <= 0) return false;
		const anchor = row.completedAt ?? row.addedAt;
		if (!anchor) return false;
		return Date.now() - new Date(anchor).getTime() < importGraceMinutes * 60_000;
	}

	/**
	 * Find another queue row for the same download (same client, same hash)
	 * that has already been imported.
	 *
	 * One torrent can end up with two rows: a failed row and the re-grab that
	 * replaced it, both picked up again when the client reports the torrent.
	 * The first row to import moves the files out, so the other one finds an
	 * empty folder. Without this check it waits for files that are never
	 * coming, re-queued on every poll.
	 */
	private async findImportedSibling(
		queueItem: typeof downloadQueue.$inferSelect
	): Promise<typeof downloadQueue.$inferSelect | null> {
		// Match in SQL, not by loading every imported row of the client and
		// filtering in JS: an install with a long history would scan the whole
		// post-import set on each import. Hashes reach this table in either
		// case, so query the raw value and both case variants; the equality on
		// info_hash still answers from idx_download_queue_info_hash.
		const idValues = new Set<string>();
		for (const raw of [queueItem.downloadId, queueItem.infoHash]) {
			if (!raw) continue;
			idValues.add(raw);
			idValues.add(raw.toLowerCase());
			idValues.add(raw.toUpperCase());
		}
		if (idValues.size === 0) return null;
		const candidates = await db
			.select()
			.from(downloadQueue)
			.where(
				and(
					ne(downloadQueue.id, queueItem.id),
					eq(downloadQueue.downloadClientId, queueItem.downloadClientId),
					inArray(downloadQueue.status, ['imported', 'seeding-imported']),
					or(
						...[...idValues].map((value) =>
							or(eq(downloadQueue.infoHash, value), eq(downloadQueue.downloadId, value))
						)
					)
				)
			);
		return candidates[0] ?? null;
	}

	/**
	 * Close a row whose folder is empty because a sibling row for the same
	 * download already imported it. Returns true when the row was closed.
	 */
	private async closeIfImportedBySibling(
		queueItem: typeof downloadQueue.$inferSelect,
		worker: ImportWorker,
		result: ImportJobResult
	): Promise<boolean> {
		const sibling = await this.findImportedSibling(queueItem);
		if (!sibling) return false;
		logger.info(
			{
				queueItemId: queueItem.id,
				title: queueItem.title,
				importedByQueueItemId: sibling.id,
				importedByTitle: sibling.title
			},
			'Download already imported by another queue item for the same download; closing this one'
		);
		worker.log('info', 'Already imported by another queue item for the same download');
		await downloadMonitor.markImported(
			queueItem.id,
			sibling.importedPath ?? '',
			queueItem.protocol as 'torrent' | 'usenet' | 'debrid'
		);
		result.success = true;
		result.error = 'Already imported';
		return true;
	}

	/**
	 * Keep a completed download retryable while the files have not landed.
	 *
	 * The poll loop re-requests the import for as long as the row is completed
	 * and not yet imported, so no timer is needed here. The attempt budget is
	 * handed back because an empty folder is not a failed attempt - spending it
	 * would hit the terminal-failure guard minutes into an hour-long wait.
	 */
	private async deferUntilFilesArrive(
		queueItem: typeof downloadQueue.$inferSelect,
		reason: string
	): Promise<void> {
		await db
			.update(downloadQueue)
			.set({
				// markImporting() moved the row to 'importing' before this check ran;
				// leaving it there parks the download until the startup sweep, since
				// only 'completed'/'stalled' rows are offered to the importer.
				status: 'completed',
				importAttempts: 0
			})
			.where(eq(downloadQueue.id, queueItem.id))
			.run();
		logger.info(
			{
				queueItemId: queueItem.id,
				title: queueItem.title,
				completedAt: queueItem.completedAt,
				reason
			},
			'Deferring import: the download folder has no importable files yet'
		);
	}

	/**
	 * Fail a download whose folder holds archives and no video, for good.
	 *
	 * Runs once the grace window is over, so an external unpacker still gets
	 * its chance. The failure is terminal: the client keeps reporting the
	 * torrent as seeding, and a plain failure would be "recovered" on the next
	 * poll and retried until the attempt budget hid the reason.
	 */
	private async failIfArchiveOnly(
		queueItem: typeof downloadQueue.$inferSelect,
		downloadPath: string,
		result: ImportJobResult
	): Promise<boolean> {
		if (!(await containsArchives(downloadPath))) return false;
		result.error = ARCHIVE_ONLY_IMPORT_ERROR;
		result.failureStage = 'path_resolution';
		result.failureReason = 'archive_only';
		logger.warn(
			{ queueItemId: queueItem.id, title: queueItem.title, downloadPath },
			'Rejecting import: the download only contains archives'
		);
		await downloadMonitor.markFailed(queueItem.id, result.error, { terminalImport: true });
		return true;
	}

	/**
	 * Blocklist a release whose import has failed for good, so that automatic
	 * searches do not grab it again. Returns whether the entry was written.
	 */
	private blocklistAfterImportFailure(
		queueItem: typeof downloadQueue.$inferSelect,
		reason: string,
		options?: { everyIndexer?: boolean }
	): boolean {
		try {
			blocklistService.addToBlocklist(
				{
					title: queueItem.title,
					infoHash: queueItem.infoHash ?? undefined,
					// An entry without an indexer applies to all of them.
					indexerId: options?.everyIndexer ? undefined : (queueItem.indexerId ?? undefined),
					size: queueItem.size ?? undefined,
					protocol: queueItem.protocol
				},
				{
					movieId: queueItem.movieId ?? undefined,
					seriesId: queueItem.seriesId ?? undefined,
					episodeIds: queueItem.episodeIds ?? undefined,
					reason: 'import_failed',
					message: `${reason} - automatic searches will skip this release`,
					expiresInHours: ImportService.IMPORT_FAILURE_BLOCKLIST_HOURS
				}
			);
			logger.info(
				{ queueId: queueItem.id, title: queueItem.title, reason },
				'Blocklisted release after terminal import failure'
			);
			return true;
		} catch (blocklistError) {
			logger.warn(
				{
					queueId: queueItem.id,
					title: queueItem.title,
					err: blocklistError
				},
				'Failed to blocklist release after terminal import failure'
			);
			return false;
		}
	}

	/**
	 * The files of a download, if they can be used as evidence against its
	 * release: the folder is certainly this download's, it could be read
	 * completely, and nothing of the download is missing from it.
	 */
	private async getDownloadEvidence(
		queueItem: typeof downloadQueue.$inferSelect,
		downloadPath: string
	): Promise<DownloadedFile[] | null> {
		if (!queueItem.clientDownloadPath) return null;
		const [client] = await db
			.select()
			.from(downloadClients)
			.where(eq(downloadClients.id, queueItem.downloadClientId))
			.limit(1);
		if (!client || this.isRootLevelImportPath(downloadPath, client)) return null;

		// A guessed mapping may point at a folder that is not this download's.
		// Without a configured local path nothing is guessed: the path is used
		// as the client reports it.
		const mapping = mapClientPathToLocalWithResult(queueItem.clientDownloadPath, {
			completeLocalPath: client.downloadPathLocal,
			completeRemotePath: client.downloadPathRemote,
			tempLocalPath: client.tempPathLocal,
			tempRemotePath: client.tempPathRemote
		});
		if (client.downloadPathLocal && !mapping.exact) return null;
		if (resolve(mapping.path) !== resolve(downloadPath)) return null;

		const files = await listDownloadedFiles(downloadPath);
		return files && isDownloadAllThere(files, queueItem.size) ? files : null;
	}

	/** Whether the download holds nothing importable because of the release itself. */
	private async findEmptyReleaseFault(
		queueItem: typeof downloadQueue.$inferSelect,
		downloadPath: string
	): Promise<ProvenFault | null> {
		const files = await this.getDownloadEvidence(queueItem, downloadPath);
		if (!files) return null;
		const context = { releaseTitle: queueItem.title, isSeries: queueItem.seriesId !== null };
		if (isDiscStructure(files, context)) return { fault: 'disc_structure', files };
		const fault = findFaultWithoutCandidates(files, context);
		// Large junk is only judged in order to replace it. Without that the
		// download keeps its retries and ends as any other failed import.
		if (fault === 'only_junk' && !(await isImportRecoveryEnabled())) return null;
		return fault && { fault, files };
	}

	/**
	 * Whether a download that is refused for dangerous files holds only junk and
	 * is to be replaced. There is no wait for more files as for an empty folder:
	 * the refusal is final either way.
	 */
	private async findDangerousReleaseFault(
		queueItem: typeof downloadQueue.$inferSelect,
		downloadPath: string
	): Promise<ProvenFault | null> {
		if (!(await isImportRecoveryEnabled())) return null;
		const files = await this.getDownloadEvidence(queueItem, downloadPath);
		return files && hasOnlyJunk(files) ? { fault: 'only_junk', files } : null;
	}

	/** Whether a series import failed because the release holds other episodes than its title names. */
	private async findWrongEpisodesFault(
		queueItem: typeof downloadQueue.$inferSelect,
		seriesData: typeof series.$inferSelect,
		downloadPath: string,
		failedFiles: readonly ImportResult[]
	): Promise<ProvenFault | null> {
		// Anime and daily numbering differs between release groups and metadata.
		if (seriesData.seriesType === 'anime' || seriesData.seriesType === 'daily') return null;
		// Any other reason to fail (disk, permissions, ffprobe) says nothing about
		// the release.
		if (failedFiles.length === 0 || !failedFiles.every((file) => file.unmatchedEpisode)) {
			return null;
		}
		const files = await this.getDownloadEvidence(queueItem, downloadPath);
		return files && hasOnlyOtherEpisodes(files, queueItem.title)
			? { fault: 'wrong_episodes', files }
			: null;
	}

	/**
	 * Whether the library already has something of this download: an earlier
	 * attempt can have moved a file there and then failed on a later step. What
	 * is left in the folder does not speak for the whole release then.
	 *
	 * Nothing records the queue row of an imported file, so any trace counts:
	 * the title or hash of the release, or a file that arrived since the grab for
	 * an episode it was meant for. A movie needs no such check, because one that
	 * has a file is not replaced.
	 */
	private async hasImportedFiles(queueItem: typeof downloadQueue.$inferSelect): Promise<boolean> {
		if (!queueItem.seriesId) return false;
		const files = await db
			.select({
				sceneName: episodeFiles.sceneName,
				infoHash: episodeFiles.infoHash,
				dateAdded: episodeFiles.dateAdded,
				seasonNumber: episodeFiles.seasonNumber,
				episodeIds: episodeFiles.episodeIds
			})
			.from(episodeFiles)
			.where(eq(episodeFiles.seriesId, queueItem.seriesId));
		const { episodeIds, seasonNumber, addedAt } = queueItem;
		return files.some((file) => {
			if (file.sceneName === queueItem.title) return true;
			if (queueItem.infoHash && file.infoHash === queueItem.infoHash) return true;
			if (addedAt && file.dateAdded && file.dateAdded < addedAt) return false;
			if (episodeIds?.length) return file.episodeIds?.some((id) => episodeIds.includes(id)) ?? true;
			return seasonNumber === null || file.seasonNumber === seasonNumber;
		});
	}

	/**
	 * Whether Cinephage may delete the folder of a bad download itself. A client
	 * can report a folder that several downloads share, and the files in it look
	 * the same as those of one download. So it has to lie below a folder that is
	 * configured for the client and carry the name of the job. Any other folder
	 * is only deleted if it holds next to nothing.
	 */
	private async mayDeleteFolder(
		queueItem: typeof downloadQueue.$inferSelect,
		files: readonly DownloadedFile[],
		jobName: string | undefined
	): Promise<boolean> {
		const size = files.reduce((sum, file) => sum + file.size, 0);
		if (size < DOWNLOAD.MIN_EPISODE_IMPORT_SIZE_BYTES) return true;
		if (!queueItem.outputPath || !jobName) return false;
		const [client] = await db
			.select()
			.from(downloadClients)
			.where(eq(downloadClients.id, queueItem.downloadClientId))
			.limit(1);
		if (!client) return false;
		const folder = resolve(queueItem.outputPath);
		const roots = this.getClientRoots(client).map((root) => resolve(root));
		return (
			basename(folder) === jobName &&
			!roots.includes(folder) &&
			roots.some((root) => folder.startsWith(root === sep ? sep : root + sep))
		);
	}

	/**
	 * Fail a download for good because its release is proven to be at fault.
	 * Retrying cannot change the content, and the retry loop would only bury
	 * the reason. The release of an automatic grab is blocklisted, as it is
	 * when the import attempts are used up, but on every indexer: its content is
	 * at fault, not the copy of one indexer. It is replaced if the user turned
	 * that on. Manual grabs are only reported (#653).
	 */
	private async failForReleaseFault(
		queueItem: typeof downloadQueue.$inferSelect,
		{ fault, files }: ProvenFault,
		result: ImportJobResult,
		canMoveFiles: boolean,
		importOptions: ImportableFileOptions
	): Promise<void> {
		// A warning about dangerous files is still worth reading.
		const reason =
			RELEASE_FAULT_MESSAGES[fault] + (result.dangerousFiles ? `. ${result.error}` : '');
		logger.warn(
			{ queueItemId: queueItem.id, title: queueItem.title, fault },
			'Import cannot succeed: the release itself is at fault'
		);
		// Without the entry a search would find the same release again, so the
		// blocklist comes first and nothing is replaced when it fails.
		const blocklisted =
			queueItem.isAutomatic === true &&
			this.blocklistAfterImportFailure(queueItem, reason, { everyIndexer: true });

		result.error = blocklisted ? `${reason} - blocklisted` : reason;
		result.failureStage = result.dangerousFiles ? 'dangerous_files' : 'path_resolution';
		result.failureReason = 'release_fault';

		let startSearch: (() => void) | undefined;
		let interruptedMessage: string | undefined;
		// A disc always stays, so the message always says where.
		let filesKept = fault === 'disc_structure';
		if (blocklisted && (await isImportRecoveryEnabled())) {
			// Nothing of the download is of use, so the job goes as well. Not so with
			// other episodes: that verdict rests on names, and a name can be wrong or
			// follow another order while the video is the right one. A disc is the
			// right content too, only not in a form that can be imported.
			const partlyImported = await this.hasImportedFiles(queueItem);
			const removeJob = fault !== 'wrong_episodes' && fault !== 'disc_structure' && !partlyImported;
			// The usenet folder follows the rules of a finished import.
			const deleteFiles =
				removeJob &&
				(queueItem.protocol !== 'usenet' ||
					(canMoveFiles && importOptions.effectiveImportMode !== ImportMode.Symlink));
			// Usenet clients delete the entry of a finished job, not its folder. Decided
			// before the removal, like everything that can fail.
			const usenetFolder =
				deleteFiles &&
				queueItem.protocol === 'usenet' &&
				(await this.mayDeleteFolder(queueItem, files, importOptions.jobName))
					? queueItem.outputPath
					: null;
			interruptedMessage = interruptedRecoveryMessage(result.error, removeJob);
			const recovery = await downloadMonitor.startImportRecovery(queueItem, {
				removeJob,
				deleteFiles,
				// A small video is searched for again even if its job has to stay.
				searchIfKept: fault === 'video_too_small',
				interruptedMessage
			});
			if (recovery.started) {
				startSearch = recovery.search;
				const removed = removeJob && !recovery.keptBecause;
				if (removed && usenetFolder) await this.cleanupUsenetSource(usenetFolder);
				if (removed) result.error += ', removed from the download client';
				result.error += ', searching for another release';
				const keptBecause = partlyImported
					? 'part of the download is already in the library'
					: recovery.keptBecause;
				if (keptBecause) result.error += ` - job kept: ${keptBecause}`;
				filesKept =
					!removed ||
					!deleteFiles ||
					queueItem.protocol === 'usenet' ||
					recovery.clientKeepsFiles === true;
			} else {
				result.error += `, no other release searched: ${recovery.reason}`;
			}
		}
		if (filesKept && queueItem.outputPath && (await fileExists(queueItem.outputPath))) {
			result.error += ` - files kept: ${queueItem.outputPath}`;
		}

		try {
			await downloadMonitor.markFailed(queueItem.id, result.error, { terminalImport: true });
		} catch (error) {
			if (!startSearch || !interruptedMessage) throw error;
			// The job may be gone, so the caller's own attempt to mark the row must
			// say that and not name the database error. No search: the row still
			// holds the slot the new grab needs.
			logger.error(
				{ queueItemId: queueItem.id, err: error },
				'Could not store the outcome of a replaced download'
			);
			throw new Error(interruptedMessage, { cause: error });
		}
		// Last, because the failed row releases the slot the new grab needs.
		startSearch?.();
	}

	/**
	 * Track a pending import that needs retry (path was invalid)
	 */
	private async trackPendingImport(queueItemId: string, reason: string): Promise<void> {
		const existing = this.pendingImports.get(queueItemId);
		const attempts = (existing?.attempts ?? 0) + 1;

		const waitingRow = await db
			.select({ completedAt: downloadQueue.completedAt, addedAt: downloadQueue.addedAt })
			.from(downloadQueue)
			.where(eq(downloadQueue.id, queueItemId))
			.get();

		// Waiting out the file-arrival window does not count against the retry
		// budget: the download is not misbehaving, it is simply not visible yet.
		if (waitingRow && (await this.stillWaitingForFiles(waitingRow))) {
			this.pendingImports.set(queueItemId, { attempts: 0, lastAttempt: Date.now(), reason });
			logger.info(
				{ queueItemId, reason, completedAt: waitingRow.completedAt },
				'Waiting for the download path before retrying the import'
			);
			return;
		}

		if (attempts > MAX_IMPORT_ATTEMPTS) {
			logger.error(
				{
					queueItemId,
					attempts,
					reason
				},
				'Max import retry attempts reached'
			);
			this.pendingImports.delete(queueItemId);
			// Mark as failed in the database
			await downloadMonitor.markFailed(
				queueItemId,
				`Import failed after ${attempts} attempts: ${reason}`,
				{ terminalImport: true }
			);
			return;
		}

		this.pendingImports.set(queueItemId, {
			attempts,
			lastAttempt: Date.now(),
			reason
		});

		logger.info(
			{
				queueItemId,
				attempts,
				reason
			},
			'Tracking pending import for retry'
		);
	}

	/**
	 * Retry pending imports that are ready
	 */
	private async retryPendingImports(): Promise<void> {
		const now = Date.now();

		for (const [queueItemId, info] of this.pendingImports) {
			// Skip if already in processing queue
			if (this.processingQueue.includes(queueItemId)) {
				continue;
			}

			// Skip if not ready for retry yet
			if (now - info.lastAttempt < IMPORT_RETRY_DELAY_MS) {
				continue;
			}

			// Check if item still exists and is in valid state
			const [queueItem] = await db
				.select({ status: downloadQueue.status })
				.from(downloadQueue)
				.where(eq(downloadQueue.id, queueItemId))
				.limit(1);

			if (
				!queueItem ||
				this.isAlreadyImportedStatus(queueItem.status) ||
				queueItem.status === 'removed' ||
				queueItem.status === 'failed'
			) {
				// Item no longer exists or is in terminal state
				this.pendingImports.delete(queueItemId);
				continue;
			}

			logger.info(
				{
					queueItemId,
					attempt: info.attempts + 1,
					reason: info.reason
				},
				'Retrying pending import'
			);

			// Try to request import again (will validate path and queue if ready)
			await this.requestImport(queueItemId);
		}
	}

	/**
	 * Process the next import in queue
	 */
	private async processNext(): Promise<void> {
		if (this.isProcessing || this.processingQueue.length === 0) {
			return;
		}

		this.isProcessing = true;
		const queueItemId = this.processingQueue.shift()!;

		try {
			await this.processImport(queueItemId);
		} catch (error) {
			logger.error(
				{
					queueItemId,
					error: error instanceof Error ? error.message : String(error)
				},
				'Import processing error'
			);
		}

		this.isProcessing = false;
		this.processNext();
	}

	/**
	 * Process a single import
	 */
	async processImport(queueItemId: string): Promise<ImportJobResult> {
		const correlationId = randomUUID();
		return runWithLogContext(
			{ correlationId, requestId: correlationId, logDomain: 'imports' },
			() => this._processImport(queueItemId, correlationId)
		);
	}

	private async _processImport(
		queueItemId: string,
		correlationId: string
	): Promise<ImportJobResult> {
		logger.info({ queueItemId }, 'Processing import');

		// Get queue item
		const [queueItem] = await db
			.select()
			.from(downloadQueue)
			.where(eq(downloadQueue.id, queueItemId))
			.limit(1);

		if (!queueItem) {
			return {
				success: false,
				queueItemId,
				importedFiles: [],
				failedFiles: [],
				totalSize: 0,
				error: 'Queue item not found'
			};
		}

		// Check if already imported
		if (isImportedQueueStatus(queueItem.status)) {
			return {
				success: true,
				queueItemId,
				importedFiles: [],
				failedFiles: [],
				totalSize: 0,
				error: 'Already imported'
			};
		}

		// Load download client for import options (if available)
		const [client] = queueItem.downloadClientId
			? await db
					.select()
					.from(downloadClients)
					.where(eq(downloadClients.id, queueItem.downloadClientId))
					.limit(1)
			: [];
		const importOptions = this.getImportOptions(client, queueItem);

		// Create ImportWorker for tracking
		const mediaType = queueItem.movieId ? 'movie' : 'episode';
		const worker = new ImportWorker({
			queueItemId,
			mediaType,
			title: queueItem.title
		});

		try {
			workerManager.spawnInBackground(worker);
		} catch (e) {
			// Concurrency limit reached - continue without worker tracking
			logger.warn(
				{
					queueItemId,
					error: e instanceof Error ? e.message : String(e)
				},
				'Could not create import worker'
			);
		}

		// Mark as importing using atomic operation
		// This prevents race conditions where two processes try to import the same item
		const markResult = await downloadMonitor.markImporting(queueItemId);

		if (markResult === 'already_importing') {
			worker.fail('Already being imported by another process');
			return {
				success: false,
				queueItemId,
				importedFiles: [],
				failedFiles: [],
				totalSize: 0,
				error: 'Already being imported by another process'
			};
		}

		if (markResult === 'already_imported') {
			worker.complete({ imported: 0, failed: 0, totalSize: 0 });
			return {
				success: true,
				queueItemId,
				importedFiles: [],
				failedFiles: [],
				totalSize: 0,
				error: 'Already imported'
			};
		}

		if (markResult === 'max_attempts') {
			worker.fail('Max import attempts exceeded');
			recordImportFailure({
				releaseTitle: queueItem.title ?? queueItemId,
				failureStage: 'max_retries',
				reason: 'max_retries_exceeded',
				downloadClientId: queueItem.downloadClientId,
				correlationId
			});
			// Loop guard: the download was delivered but could not be imported
			// after MAX_IMPORT_ATTEMPTS tries. Without this the missing-content
			// search re-grabs the identical release forever - each re-grab
			// duplicate-links to the still-present client torrent and fails the
			// same way. Automatic acquisitions only: interactive grabs stay
			// under the user's control.
			if (queueItem.isAutomatic) {
				const attempts = (queueItem.importAttempts ?? 0) + 1;
				this.blocklistAfterImportFailure(
					queueItem,
					`Import failed after ${attempts} attempts` +
						(queueItem.errorMessage ? `: ${queueItem.errorMessage}` : '')
				);
			}
			return {
				success: false,
				queueItemId,
				importedFiles: [],
				failedFiles: [],
				totalSize: 0,
				error: 'Max import attempts exceeded'
			};
		}

		if (markResult === 'not_found') {
			worker.fail('Queue item not found');
			return {
				success: false,
				queueItemId,
				importedFiles: [],
				failedFiles: [],
				totalSize: 0,
				error: 'Queue item not found'
			};
		}

		try {
			// Set source path
			const downloadPath = queueItem.outputPath || queueItem.clientDownloadPath;
			if (downloadPath) {
				worker.setSourcePath(downloadPath);
			}

			// Fetch download info from client to determine if we can move files
			// Seeding torrents can't be moved (canMoveFiles=false) - must use hardlink/copy
			// Usenet downloads can always be moved (canMoveFiles=true)
			// The global "Copy" setting overrides to always keep source files.
			const {
				importMode: globalImportMode,
				preferHardlink,
				minimumFreeSpaceGb,
				deleteEmptyFolders,
				recycleEnabled,
				extraFileExtensions,
				preservePermissions,
				chmodFile
			} = await getFileManagementSettings();
			importOptions.minimumFreeSpaceGb = minimumFreeSpaceGb;
			importOptions.deleteEmptyFolders = deleteEmptyFolders;
			importOptions.recycleEnabled = recycleEnabled;
			importOptions.extraFileExtensions = extraFileExtensions;
			importOptions.preferHardlink = preferHardlink;
			importOptions.preservePermissions = preservePermissions;
			importOptions.chmodFile = chmodFile;
			let canMoveFiles = globalImportMode === 'move'; // only move mode deletes the source
			const effectiveImportMode =
				globalImportMode === 'symlink' ? ImportMode.Symlink : ImportMode.Auto;
			importOptions.effectiveImportMode = effectiveImportMode;

			if (globalImportMode === 'move') {
				// Only check the download client's seeding state when the user wants moves
				if (client) {
					try {
						const clientManager = getDownloadClientManager();
						const clientInstance = await clientManager.getClientInstance(client.id);

						if (clientInstance) {
							const downloadId = queueItem.infoHash || queueItem.downloadId;
							const downloadInfo = await clientInstance.getDownload(downloadId);

							if (downloadInfo) {
								canMoveFiles = downloadInfo.canMoveFiles;
								importOptions.jobName = downloadInfo.name;
								logger.debug(
									{
										canMoveFiles,
										status: downloadInfo.status,
										protocol: queueItem.protocol,
										downloadId
									},
									'Determined import mode from download client'
								);
							}
						}
					} catch (err) {
						logger.warn(
							{
								error: err instanceof Error ? err.message : String(err),
								queueItemId
							},
							'Failed to get download info for import mode detection, defaulting to hardlink'
						);
						// If we can't determine, prefer hardlink/copy (safer for seeding)
						canMoveFiles = queueItem.protocol === 'usenet';
					}
				} else {
					// No client info, use protocol to guess
					canMoveFiles = queueItem.protocol === 'usenet';
				}
			}

			// Determine what to import based on linked media
			let result: ImportJobResult;
			if (queueItem.movieId) {
				result = await this.importMovie(queueItem, worker, importOptions, canMoveFiles);
			} else if (queueItem.seriesId) {
				result = await this.importSeries(queueItem, worker, importOptions, canMoveFiles);
			} else {
				throw new Error('No linked movie or series');
			}

			// Complete worker
			if (result.success) {
				worker.complete({
					imported: result.importedFiles.length,
					failed: result.failedFiles.length,
					totalSize: result.totalSize
				});
				void resolveImportFailures({
					releaseTitle: queueItem.title,
					downloadClientId: queueItem.downloadClientId
				});
			} else if (result.deferred) {
				worker.defer(result.error || 'Import deferred');
			} else {
				worker.fail(result.error || 'Import failed', {
					expected:
						result.failureReason === 'audio_language_loss' ||
						result.failureReason === 'newer_library_file' ||
						result.failureReason === 'not_monitored' ||
						result.failureReason === 'not_upgrade' ||
						result.failureReason === 'release_fault'
				});
				// Persist import failure for diagnostic reports (fire-and-forget)
				const downloadPath = queueItem.outputPath || queueItem.clientDownloadPath;
				recordImportFailure({
					releaseTitle: queueItem.title ?? queueItem.id,
					sourcePath: downloadPath ?? undefined,
					failureStage: result.failureStage ?? 'transfer',
					reason: result.failureReason ?? 'transfer_failed',
					reasonDetail: result.error,
					dangerousFiles: result.dangerousFiles,
					downloadClientId: queueItem.downloadClientId,
					correlationId
				});
			}

			return result;
		} catch (error) {
			const errorMessage = error instanceof Error ? error.message : String(error);
			await downloadMonitor.markFailed(queueItemId, errorMessage);
			worker.fail(errorMessage);

			// Persist the exception case
			recordImportFailure({
				releaseTitle: queueItem.title ?? queueItemId,
				failureStage: 'transfer',
				reason: 'transfer_failed',
				reasonDetail: errorMessage,
				downloadClientId: queueItem.downloadClientId,
				correlationId
			});

			return {
				success: false,
				queueItemId,
				importedFiles: [],
				failedFiles: [],
				totalSize: 0,
				error: errorMessage
			};
		}
	}

	/**
	 * Import a movie download
	 *
	 * @param queueItem - Queue item to import
	 * @param worker - Import worker for tracking
	 * @param importOptions - File detection options
	 * @param canMoveFiles - Whether files can be moved (false for seeding torrents)
	 */
	private async importMovie(
		queueItem: typeof downloadQueue.$inferSelect,
		worker: ImportWorker,
		importOptions: ImportableFileOptions,
		canMoveFiles: boolean
	): Promise<ImportJobResult> {
		const result: ImportJobResult = {
			success: false,
			queueItemId: queueItem.id,
			importedFiles: [],
			failedFiles: [],
			totalSize: 0
		};

		// Get movie info
		const [movie] = await db
			.select()
			.from(movies)
			.where(eq(movies.id, queueItem.movieId!))
			.limit(1);

		if (!movie) {
			result.error = 'Movie not found in library';
			result.failureStage = 'library_entity';
			result.failureReason = 'library_entity_missing';
			await downloadMonitor.markFailed(queueItem.id, result.error, { terminalImport: true });
			return result;
		}

		worker.log('info', `Importing movie: ${movie.title}`);

		// Get root folder
		const [rootFolder] = movie.rootFolderId
			? await db.select().from(rootFolders).where(eq(rootFolders.id, movie.rootFolderId)).limit(1)
			: [];

		if (!rootFolder) {
			result.error = 'Root folder not found';
			result.failureStage = 'root_folder';
			result.failureReason = 'root_folder_unavailable';
			await downloadMonitor.markFailed(queueItem.id, result.error, { terminalImport: true });
			return result;
		}

		// Check if root folder is read-only
		if (rootFolder.readOnly) {
			result.error = 'Cannot import to read-only root folder';
			result.failureStage = 'root_folder';
			result.failureReason = 'root_folder_unavailable';
			await downloadMonitor.markFailed(queueItem.id, result.error, { terminalImport: true });
			worker.log('error', 'Root folder is read-only, cannot import files');
			return result;
		}

		// Get download path
		const downloadPath = queueItem.outputPath || queueItem.clientDownloadPath;
		if (!downloadPath) {
			result.error = 'Download path not available';
			result.failureStage = 'path_resolution';
			result.failureReason = 'path_unavailable';
			await downloadMonitor.markFailed(queueItem.id, result.error);
			return result;
		}

		// Check for dangerous/executable files (malware protection)
		const dangerousScan = await this.scanForDangerousFiles(downloadPath);
		if (dangerousScan.hasDangerousFiles) {
			const fileList = dangerousScan.dangerousFiles
				.map((f) => `${basename(f.path)} (${f.extension})`)
				.join(', ');
			result.error = `Caution: Found potentially dangerous files: ${fileList}`;
			result.failureStage = 'dangerous_files';
			result.failureReason = 'dangerous_files_detected';
			result.dangerousFiles = dangerousScan.dangerousFiles;
			logger.warn(
				{
					downloadPath,
					dangerousFiles: dangerousScan.dangerousFiles
				},
				'Rejecting import due to dangerous files'
			);
			const fault = await this.findDangerousReleaseFault(queueItem, downloadPath);
			if (fault) {
				await this.failForReleaseFault(queueItem, fault, result, canMoveFiles, importOptions);
				return result;
			}
			await downloadMonitor.markFailed(queueItem.id, result.error, { terminalImport: true });
			worker.log('error', result.error);
			return result;
		}

		// Find video files in download
		const videoFiles = await this.findImportableFiles(downloadPath, importOptions);

		if (videoFiles.length === 0) {
			if (await this.closeIfImportedBySibling(queueItem, worker, result)) {
				return result;
			}
			if (await this.stillWaitingForFiles(queueItem)) {
				await this.deferUntilFilesArrive(queueItem, 'Movie import');
				result.error = 'Waiting for files to appear in the download folder';
				result.deferred = true;
				return result;
			}
			const fault = await this.findEmptyReleaseFault(queueItem, downloadPath);
			// Archives next to a disc are not what keeps it from being imported.
			if (
				fault?.fault !== 'disc_structure' &&
				(await this.failIfArchiveOnly(queueItem, downloadPath, result))
			) {
				return result;
			}
			if (fault) {
				await this.failForReleaseFault(queueItem, fault, result, canMoveFiles, importOptions);
				return result;
			}
			result.error = 'No video files found in download';
			result.failureStage = 'path_resolution';
			result.failureReason = 'path_unavailable';
			await downloadMonitor.markFailed(queueItem.id, result.error);
			return result;
		}

		// Check for user-configured blocked video extensions
		const blockedExtCheck = await this.checkBlockedVideoExtensions(
			videoFiles,
			rootFolder.blockedVideoExtensions,
			queueItem
		);
		if (blockedExtCheck) {
			result.error = blockedExtCheck;
			result.failureStage = 'path_resolution';
			result.failureReason = 'path_unavailable';
			await downloadMonitor.markFailed(queueItem.id, result.error, { terminalImport: true });
			worker.log('error', result.error);
			return result;
		}

		worker.setTotalFiles(1); // Movies typically have 1 main file

		// For movies, typically take the largest file
		const mainFile = await this.resolveImportFile(
			videoFiles.sort((a, b) => b.size - a.size)[0],
			downloadPath,
			importOptions
		);

		if (!mainFile) {
			result.error = 'No importable files found in download';
			await downloadMonitor.markFailed(queueItem.id, result.error);
			return result;
		}

		// Build destination path
		const movieFolder = join(rootFolder.path, movie.path);
		const allowStrmProbe = movie.scoringProfileId !== 'streamer';
		const mediaInfo = await mediaInfoService.extractMediaInfo(mainFile.path, { allowStrmProbe });
		// A file ffprobe cannot read is not importable: it is still
		// downloading, corrupt, or a fragment adopted by mistake (#532).
		// STRM placeholders never reach here - they get synthetic info.
		const probeFailure = this.getMediaProbeFailure(mainFile.path, mediaInfo);
		if (probeFailure) {
			result.failedFiles.push(probeFailure);
			result.error = probeFailure.error;
			result.failureStage = 'path_resolution';
			result.failureReason = 'path_unavailable';
			worker.fileProcessed(basename(mainFile.path), false, probeFailure.error);
			await downloadMonitor.markFailed(queueItem.id, probeFailure.error!);
			return result;
		}
		// Check for existing file (upgrade scenario)
		const existingFiles = await db
			.select()
			.from(movieFiles)
			.where(eq(movieFiles.movieId, movie.id));

		const importedMetadata = this.buildImportedMetadata(queueItem, mainFile.path, mediaInfo);
		const newResolution = importedMetadata.quality?.resolution as Resolution | undefined;
		const { multiQuality } = await resolveMovieMultiQuality(
			movie.desiredQualities,
			movie.scoringProfileId
		);

		const fileName = await this.buildMovieFileName(movie, mainFile.path, queueItem, mediaInfo);
		const destFileName = recordedSpelling(
			existingFiles,
			multiQuality
				? movieVersionFileName(fileName, newResolution, existingFiles, movieFolder)
				: fileName
		);
		let destPath = join(movieFolder, destFileName);

		// Content-identity guard (#598): the library may already have this
		// exact content under a different path/name (e.g. a re-grab, or an
		// unmatched download enrolled against a title it's already in).
		// Skip the physical transfer entirely and point the record at the
		// file that's already there instead of writing a duplicate.
		// The row only counts while its file is on disk as recorded; a stale
		// row must not turn a download into a skipped "import".
		const isStrmFile = extname(mainFile.path).toLowerCase() === '.strm';
		const duplicateOf = await firstMatchOnDisk(
			existingFiles.filter((file) =>
				contentAlreadyPresent(file, queueItem.infoHash, mainFile.size, mediaInfo, isStrmFile)
			),
			movieFolder,
			worker,
			{ movieId: movie.id, queueId: queueItem.id }
		);
		if (duplicateOf) {
			destPath = join(movieFolder, duplicateOf.relativePath);
		}

		// Audio guard, before anything of an existing file is touched: the
		// transfer overwrites a file at the destination path, and the files
		// selected below are deleted after it.
		const wouldRetire = new Set(
			computeMovieReplacement({
				existingFiles,
				newResolution,
				multiQuality,
				retire: true,
				keepFileIds: duplicateOf ? [duplicateOf.id] : []
			})
		);
		const filesAtStake = existingFiles.filter(
			(file) =>
				!this.isStreamingPlaceholder(file) &&
				(wouldRetire.has(file.id) || (!duplicateOf && file.relativePath === destFileName))
		);
		const notOwnLeftover = filesAtStake.filter(
			(file) => !isOwnLeftover(queueItem, file, destFileName, mainFile.size)
		);
		if (arrivedSinceGrab(queueItem, notOwnLeftover)) {
			await this.holdBackImport(queueItem, worker, result);
			return result;
		}
		const audioLoss = await findLostAudio({
			mediaType: 'movie',
			itemId: movie.id,
			isAutomatic: Boolean(queueItem.isAutomatic),
			existing: filesAtStake.map((file) => this.guardedFile('movie', file, queueItem)),
			incoming: mediaInfo,
			takenFor: this.languagesTakenFor(queueItem)
		});
		if (audioLoss && queueItem.isAutomatic) {
			const error = this.describeRefusedFiles([audioLoss]);
			result.failedFiles.push({
				success: false,
				sourcePath: mainFile.path,
				error,
				audioLoss,
				refusedMediaInfo: mediaInfo
			});
			worker.fileProcessed(basename(mainFile.path), false, error);
			await this.failRefusedImport(queueItem, worker, result);
			return result;
		}

		// Grab-time upgrade flag is advisory only; the actual replacement is
		// recomputed from current state after the transfer (below).
		const isUpgrade = queueItem.isUpgrade || false;

		// Log upgrade detection but DON'T delete old files yet - wait until new file is imported
		if (existingFiles.some((file) => file.relativePath !== destFileName) && isUpgrade) {
			logger.info(
				{
					movieId: movie.id,
					existingCount: existingFiles.length
				},
				'Upgrade detected - will replace existing files after successful import'
			);
		}

		let transferResult: TransferResult;
		if (duplicateOf) {
			logger.info(
				{ movieId: movie.id, queueId: queueItem.id, existingFileId: duplicateOf.id },
				'Skipping transfer - identical content already in the library (#598)'
			);
			worker.log('info', `Already in library as ${basename(destPath)} - skipping transfer`);
			transferResult = {
				success: true,
				sourcePath: mainFile.path,
				destPath,
				mode: 'skip-duplicate',
				sizeBytes: duplicateOf.size ?? mainFile.size
			};
			worker.fileProcessed(basename(mainFile.path), true);
			worker.setDestinationPath(destPath);
		} else {
			// Check minimum free space on the destination before transferring
			const minFreeGb = importOptions.minimumFreeSpaceGb ?? 0;
			if (minFreeGb > 0) {
				const hasSpace = await hasSufficientDiskSpace(rootFolder.path, minFreeGb);
				if (!hasSpace) {
					const msg = `Insufficient disk space on destination: less than ${minFreeGb} GB free`;
					result.error = msg;
					result.failureStage = 'disk_space';
					result.failureReason = 'insufficient_disk_space';
					worker.log('error', msg);
					await downloadMonitor.markFailed(queueItem.id, msg);
					return result;
				}
			}

			// Transfer the file FIRST (keep old file until new one is successfully imported)
			// Use ImportMode.Auto to decide based on canMoveFiles:
			// - Seeding torrents (canMoveFiles=false): Use hardlink/copy to preserve source
			// - Usenet/completed (canMoveFiles=true): Use move for efficiency
			worker.log('info', `Transferring file to: ${destPath} (canMoveFiles=${canMoveFiles})`);
			const preserveSymlinks = rootFolder.preserveSymlinks ?? false;
			transferResult = await transferFileWithMode(mainFile.path, destPath, {
				importMode: importOptions.effectiveImportMode ?? ImportMode.Auto,
				canMoveFiles,
				preserveSymlinks,
				preferHardlink: importOptions.preferHardlink ?? true,
				permissions: {
					preservePermissions: importOptions.preservePermissions ?? false,
					chmodFile: importOptions.chmodFile ?? ''
				}
			});

			if (!transferResult.success) {
				result.failedFiles.push({
					success: false,
					sourcePath: mainFile.path,
					error: transferResult.error
				});
				result.error = `Failed to transfer file: ${transferResult.error}`;
				result.failureStage = 'transfer';
				result.failureReason = 'transfer_failed';
				worker.fileProcessed(basename(mainFile.path), false, transferResult.error);
				await downloadMonitor.markFailed(queueItem.id, result.error);
				return result;
			}

			worker.fileTransferred(
				basename(mainFile.path),
				transferResult.mode === 'symlink'
					? 'symlink'
					: transferResult.mode === 'hardlink'
						? 'hardlink'
						: transferResult.mode === 'move'
							? 'move'
							: 'copy'
			);
			warnIfHardlinkFellBackToCopy(
				worker,
				transferResult,
				importOptions.preferHardlink,
				mainFile.path,
				destPath
			);
			worker.setDestinationPath(destPath);

			if (importOptions.deleteEmptyFolders && transferResult.mode === 'move') {
				await removeEmptyDirectories(dirname(mainFile.path), downloadPath);
			}

			if (importOptions.extraFileExtensions?.length) {
				await copyExtraFiles(
					dirname(mainFile.path),
					dirname(destPath),
					importOptions.extraFileExtensions,
					transferResult.mode === 'move',
					{
						preservePermissions: importOptions.preservePermissions ?? false,
						chmodFile: importOptions.chmodFile ?? ''
					}
				);
			}
		}

		// Create or update file record (deduplication). A content-identity
		// match reuses the existing row's path, not the freshly computed name.
		const relativePath = duplicateOf ? duplicateOf.relativePath : destFileName;

		// Decide on the database as it is now, not on the pre-transfer snapshot
		// (#680): a long transfer gives the library scanner time to index this very
		// path, and the snapshot was taken before the transfer began.
		const existingFileRecord = duplicateOf
			? [duplicateOf]
			: await db
					.select()
					.from(movieFiles)
					.where(and(eq(movieFiles.movieId, movie.id), eq(movieFiles.relativePath, relativePath)));

		const fileData = {
			movieId: movie.id,
			relativePath,
			size: transferResult.sizeBytes,
			dateAdded: new Date().toISOString(),
			sceneName: importedMetadata.sceneName,
			releaseGroup: importedMetadata.releaseGroup,
			edition: importedMetadata.edition,
			quality: importedMetadata.quality,
			mediaInfo,
			infoHash: queueItem.infoHash ?? undefined,
			filenameSignature: normalizeFilename(basename(relativePath))
		};

		let fileId: string;
		if (existingFileRecord.length > 0) {
			// Update existing record instead of creating duplicate
			fileId = existingFileRecord[0].id;
			await db.update(movieFiles).set(fileData).where(eq(movieFiles.id, fileId));
			logger.info({ movieId: movie.id, fileId }, 'Updated existing movie file record');
		} else {
			// Create the record, but let the unique (movie, path) index arbitrate: a
			// scanner pass can still land between the query above and this insert.
			// The upsert returns the id actually stored, so the replacement logic
			// below keeps the file that exists rather than a phantom id.
			const [row] = await db
				.insert(movieFiles)
				.values({ id: randomUUID(), ...fileData })
				.onConflictDoUpdate({
					target: [movieFiles.movieId, movieFiles.relativePath],
					set: fileData
				})
				.returning({ id: movieFiles.id });
			fileId = row.id;
		}

		// A scan during the transfer may have listed the partial file as unmatched (#1054).
		await db.delete(unmatchedFiles).where(eq(unmatchedFiles.path, destPath));

		// Update movie hasFile flag, and clear the consecutive-failure counter
		// (FailureCapSpecification) now that a search has actually succeeded.
		await db
			.update(movies)
			.set({ hasFile: true, consecutiveFailureCount: 0 })
			.where(eq(movies.id, movie.id));

		// Audio-language verification (phase D): compare probed audio against
		// the effective preference and maintain the shortfall flag.
		await recalculateMovieShortfall(movie.id);
		const mislabelled = await this.blocklistMislabelledRelease(queueItem, worker, [mediaInfo]);
		const retry = await this.planRetry(queueItem, mislabelled, { countsAsFailure: false });
		const statusReason = this.joinReasons(
			mislabelled?.message,
			retry?.message,
			audioLoss ? this.reportManualLoss(worker, [audioLoss]) : undefined
		);

		result.totalSize = transferResult.sizeBytes || 0;
		result.success = true;

		// Mark as imported (protocol determines if it shows as 'seeding-imported' or 'imported')
		await downloadMonitor.markImported(
			queueItem.id,
			destPath,
			queueItem.protocol as 'torrent' | 'usenet'
		);

		// NOW delete old files (after successful import - so media is never missing).
		// Replacement is recomputed from CURRENT library state - the grab-time
		// isUpgrade flag is advisory only (it may be weeks stale). Reload the
		// movie's files: the pre-transfer snapshot can be outdated (scanner
		// activity during the transfer window).
		const currentFiles = await db.select().from(movieFiles).where(eq(movieFiles.movieId, movie.id));
		const replaceIdSet = new Set(
			computeMovieReplacement({
				existingFiles: currentFiles,
				newResolution,
				multiQuality,
				retire: true,
				keepFileIds: [fileId]
			})
		);

		// Journal the pending retirement BEFORE deleting: a crash here leaves a
		// 'registered' operation that startup recovery completes.
		const journalId = randomUUID();
		await db.insert(importOperations).values({
			id: journalId,
			queueId: queueItem.id,
			mediaType: 'movie',
			movieId: movie.id,
			protocol: queueItem.protocol,
			destinationPath: destPath,
			newFileId: fileId,
			pendingOldFileIds: [...replaceIdSet],
			status: 'registered'
		});

		const deletedFileIds: string[] = [];
		const failedDeleteIds: string[] = [];
		if (replaceIdSet.size > 0) {
			logger.info(
				{
					movieId: movie.id,
					existingCount: currentFiles.length,
					replaceCount: replaceIdSet.size,
					multiQuality
				},
				'Import successful - now deleting old files'
			);

			for (const oldFile of currentFiles) {
				// Only delete files selected for replacement by the bucket logic
				if (!replaceIdSet.has(oldFile.id)) continue;

				const deleteResult = await this.deleteMovieFile(
					oldFile.id,
					movie.id,
					importOptions.recycleEnabled
				);
				if (deleteResult.success) {
					logger.info(
						{
							movieId: movie.id,
							oldFileId: oldFile.id,
							oldPath: oldFile.relativePath
						},
						'Deleted old movie file after upgrade'
					);
					deletedFileIds.push(oldFile.id);
				} else {
					logger.warn(
						{
							movieId: movie.id,
							oldFileId: oldFile.id,
							error: deleteResult.error
						},
						'Failed to delete old movie file after upgrade'
					);
					failedDeleteIds.push(oldFile.id);
				}
			}
		}

		// Close the journal: completed, or recovery_required when physical
		// deletions failed (their rows were kept on purpose).
		await db
			.update(importOperations)
			.set({
				status: failedDeleteIds.length > 0 ? 'recovery_required' : 'completed',
				failedOldFileIds: failedDeleteIds.length > 0 ? failedDeleteIds : null,
				completedAt: new Date().toISOString(),
				updatedAt: new Date().toISOString()
			})
			.where(eq(importOperations.id, journalId));

		// State-based upgrade report: an import "was an upgrade" when it
		// actually retired existing files - not when a grab-time flag said so.
		const wasUpgrade = deletedFileIds.length > 0;

		result.importedFiles.push({
			success: true,
			sourcePath: mainFile.path,
			destPath,
			fileId,
			wasUpgrade,
			replacedFileIds: deletedFileIds.length > 0 ? deletedFileIds : undefined,
			sceneName: fileData.sceneName,
			releaseGroup: fileData.releaseGroup,
			transferMode: transferResult.mode,
			quality: fileData.quality
		});

		worker.fileProcessed(basename(destPath), true);
		if (wasUpgrade) {
			worker.upgrade('previous version', basename(destPath));
		}

		// Create history record
		await this.createHistoryRecord(queueItem, 'imported', {
			importedPath: destPath,
			movieFileId: fileId,
			title: fileData.sceneName,
			releaseGroup: fileData.releaseGroup,
			quality: fileData.quality,
			transferMode: transferResult.mode,
			importedFiles: result.importedFiles,
			statusReason
		});

		logger.info(
			{
				movieId: movie.id,
				title: movie.title,
				destPath,
				wasUpgrade,
				replacedFiles: deletedFileIds.length
			},
			'Movie imported successfully'
		);

		// Emit event for SSE clients and buffer for replay
		const movieEvent = {
			mediaType: 'movie' as const,
			movieId: movie.id,
			importedPath: destPath,
			file: {
				id: fileId,
				relativePath: relativePath,
				size: transferResult.sizeBytes,
				dateAdded: fileData.dateAdded,
				sceneName: fileData.sceneName,
				releaseGroup: fileData.releaseGroup,
				quality: fileData.quality,
				mediaInfo,
				edition: fileData.edition
			},
			wasUpgrade,
			replacedFileIds: deletedFileIds.length > 0 ? deletedFileIds : undefined,
			timestamp: Date.now()
		};
		this.emit('file:imported', movieEvent);
		eventBuffer.add(movieEvent);
		libraryMediaEvents.emitMovieUpdated(movie.id);

		// Tell connected media servers (Jellyfin/Plex/Emby) about the new file.
		getMediaBrowserNotifier().queueUpdate(destPath, wasUpgrade ? 'Modified' : 'Created', 'import');

		// Tell any arr-compat clients (Pulsarr, Notifiarr, ...) that registered
		// a webhook - never let a slow/unreachable third-party endpoint delay
		// the import response.
		notifyMovieDownload(
			{
				id: movie.id,
				title: movie.title,
				tmdbId: movie.tmdbId,
				folderPath: dirname(destPath)
			},
			{
				fileId,
				sourcePath: mainFile.path,
				relativePath,
				path: destPath,
				quality:
					[fileData.quality?.resolution, fileData.quality?.source].filter(Boolean).join(' ') ||
					'Unknown',
				size: transferResult.sizeBytes ?? 0
			},
			wasUpgrade,
			queueItem.downloadId
		).catch((err) => {
			logger.warn(
				{ movieId: movie.id, err: err instanceof Error ? err.message : String(err) },
				'Failed to notify arr-compat webhooks'
			);
		});

		publishImport({
			mediaType: 'movie',
			mediaId: movie.id,
			releaseName: fileData.sceneName ?? relativePath,
			quality: fileData.quality,
			wasUpgrade,
			note: statusReason
		});

		// The old files are gone and the slot is free: the search compares with
		// the file that was just imported.
		retry?.start?.();

		// Optional sidecar files (.nfo + poster/fanart) - see NfoGenerator.ts /
		// SidecarImageService.ts for why this exists (Jellyfin never probes
		// .strm files during a scan, so a movie can otherwise sit with no
		// known resolution/duration indefinitely). Never let a write failure
		// here fail an otherwise-successful import.
		const sidecarSettings = getSidecarSettings();
		if (sidecarSettings.enabled) {
			try {
				const nfoPath = nfoPathFor(destPath);
				if (await shouldWriteSidecar(nfoPath, sidecarSettings.overwriteExisting)) {
					await writeFile(
						nfoPath,
						buildMovieNfo(movie, fileData, sidecarSettings.includeArtwork),
						'utf-8'
					);
				}

				if (sidecarSettings.includeArtwork) {
					const movieFolder = folderOf(destPath);
					const { poster, fanart } = movieArtworkPaths(movieFolder);
					await Promise.all([
						downloadSidecarImage(
							tmdbImageUrl(movie.posterPath),
							poster,
							sidecarSettings.overwriteExisting
						),
						downloadSidecarImage(
							tmdbImageUrl(movie.backdropPath),
							fanart,
							sidecarSettings.overwriteExisting
						)
					]);
				}
			} catch (err) {
				logger.warn(
					{ movieId: movie.id, err: err instanceof Error ? err.message : String(err) },
					'Failed to write sidecar files'
				);
			}
		}

		// Trigger subtitle search asynchronously (don't await to avoid blocking)
		this.triggerSubtitleSearch('movie', movie.id).catch((err) => {
			logger.warn(
				{
					movieId: movie.id,
					error: err instanceof Error ? err.message : String(err)
				},
				'[ImportService] Failed to trigger subtitle search for movie'
			);
		});

		// For usenet downloads, delete source folder (no seeding needed)
		// Skip when symlink mode is active; the library symlinks point at the source, so deleting it would break them
		// Skip when canMoveFiles=false; user has configured copy mode and wants to keep the source
		if (
			queueItem.protocol === 'usenet' &&
			queueItem.outputPath &&
			canMoveFiles &&
			importOptions.effectiveImportMode !== ImportMode.Symlink
		) {
			// Only the largest video was imported (videoFiles is sorted by size).
			// Another one of at least half its size is likely a second part or
			// another cut that exists nowhere else; anything smaller is taken to
			// be a sample or bonus material and goes with the folder.
			const comparableCount = videoFiles
				.slice(1)
				.filter((file) => file.size * 2 >= videoFiles[0].size).length;
			const leftDisc = await this.describeLeftDisc(queueItem.outputPath, false);
			let note: string | undefined;
			let content: FolderContents | undefined;
			if (comparableCount > 0 || leftDisc) {
				note =
					(leftDisc
						? `Imported ${basename(mainFile.path)}; ${leftDisc}`
						: `Imported the largest of ${videoFiles.length} video files;` +
							` ${comparableCount} more of at least half its size not imported`) +
					` - download folder kept: ${queueItem.outputPath}`;
				logger.warn(
					{
						queueId: queueItem.id,
						movieId: movie.id,
						title: queueItem.title,
						comparableCount,
						leftDisc,
						keptSourcePath: queueItem.outputPath
					},
					'Download holds more than was imported - keeping the usenet source'
				);
			} else {
				({ note, content } = await this.describeSharedSource(
					queueItem,
					queueItem.outputPath,
					result.importedFiles,
					importOptions.jobName
				));
			}
			if (note) {
				worker.log('warn', note);
				await this.appendHistoryReason(queueItem, fileId, note).catch((err) => {
					logger.warn(
						{ queueId: queueItem.id, err: err instanceof Error ? err.message : String(err) },
						'[ImportService] Failed to note the kept usenet source in the history'
					);
				});
			} else {
				this.cleanupUsenetSource(queueItem.outputPath, content).catch((err) => {
					logger.warn(
						{
							outputPath: queueItem.outputPath,
							error: err instanceof Error ? err.message : String(err)
						},
						'[ImportService] Failed to cleanup usenet source'
					);
				});
			}
		}

		return result;
	}

	/**
	 * Remember a release whose title promised a wanted audio language that the
	 * probe of its imported files disproves. The files stay in the library (a
	 * copy in the wrong language beats none); the blocklist entry keeps
	 * automatic searches from picking the same release again. As for #653,
	 * interactive grabs are reported but never blocklisted.
	 *
	 * @param refused - the losses when no file was imported because of them
	 * @returns undefined when nothing is wrong
	 */
	private async blocklistMislabelledRelease(
		queueItem: typeof downloadQueue.$inferSelect,
		worker: ImportWorker,
		files: ProbedMediaInfo[],
		episodeIds?: string[],
		refused?: AudioLoss[]
	): Promise<MislabelVerdict | undefined> {
		const itemId = queueItem.movieId ?? queueItem.seriesId;
		if (!itemId) return undefined;
		const mislabelled = await findMislabelledAudio({
			mediaType: queueItem.movieId ? 'movie' : 'series',
			itemId,
			episodeIds,
			releaseTitle: queueItem.title,
			files
		});
		if (!mislabelled) return undefined;

		const message =
			`Release title claims ${this.languageNames(mislabelled.claimed)} audio, but ` +
			(refused
				? this.describeRefusedFiles(refused)
				: `the imported audio is ${this.languageNames(mislabelled.probed)}`) +
			(queueItem.isAutomatic ? ' - automatic searches will skip this release' : '');
		worker.log('warn', message);
		logger.warn(
			{
				queueId: queueItem.id,
				title: queueItem.title,
				isAutomatic: queueItem.isAutomatic,
				...mislabelled
			},
			'Release does not contain the audio language its title claims'
		);

		const blocklisted = this.blocklistForAudio(
			queueItem,
			'bad_release',
			message,
			ImportService.MISLABELLED_AUDIO_BLOCKLIST_HOURS
		);
		// Without the blocklist entry the search would find this release again.
		return { message, searchAgain: blocklisted && mislabelled.listed };
	}

	/**
	 * Look for another release after a proven mislabel, through the same gates
	 * as after a download that the client failed, at most once a day.
	 */
	private async planRetry(
		queueItem: typeof downloadQueue.$inferSelect,
		mislabelled: MislabelVerdict | undefined,
		options: { countsAsFailure: boolean; episodeIds?: string[] }
	): Promise<Retry | undefined> {
		if (!mislabelled?.searchAgain) return undefined;
		try {
			const plan = await downloadMonitor.planResearchAfterMislabel(
				{
					id: queueItem.id,
					title: queueItem.title,
					protocol: queueItem.protocol,
					movieId: queueItem.movieId,
					seriesId: queueItem.seriesId,
					episodeIds: queueItem.episodeIds?.length
						? queueItem.episodeIds
						: (options.episodeIds ?? null)
				},
				{ countsAsFailure: options.countsAsFailure }
			);
			return 'start' in plan
				? { message: 'a new search was started', start: plan.start }
				: { message: `no new search: ${plan.blockedBy}` };
		} catch (error) {
			// The scheduled searches still look for the language.
			logger.warn(
				{ queueId: queueItem.id, title: queueItem.title, err: error },
				'Could not search again after a mislabelled release'
			);
			return undefined;
		}
	}

	/**
	 * Blocklist an automatic grab because of its audio. Returns whether it is.
	 *
	 * The entry does not expire when the release was taken only for a language
	 * that the library file lacks. The file still lacks it, so nothing else would
	 * keep the same release from being downloaded again after the entry expired.
	 */
	private blocklistForAudio(
		queueItem: typeof downloadQueue.$inferSelect,
		reason: 'bad_release' | 'import_failed',
		message: string,
		expiresInHours: number
	): boolean {
		if (!queueItem.isAutomatic) return false;
		try {
			const forLanguage = this.languagesTakenFor(queueItem).length > 0;
			blocklistService.addToBlocklist(
				{
					title: queueItem.title,
					infoHash: queueItem.infoHash ?? undefined,
					indexerId: queueItem.indexerId ?? undefined,
					size: queueItem.size ?? undefined,
					protocol: queueItem.protocol
				},
				{
					movieId: queueItem.movieId ?? undefined,
					seriesId: queueItem.seriesId ?? undefined,
					episodeIds: queueItem.episodeIds ?? undefined,
					reason,
					message: forLanguage
						? `${message}; it was taken only for this language, so this entry does not expire`
						: message,
					expiresInHours: forLanguage ? undefined : expiresInHours
				}
			);
			return true;
		} catch (blocklistError) {
			logger.warn(
				{ queueId: queueItem.id, title: queueItem.title, reason, err: blocklistError },
				'Failed to blocklist a release after its import'
			);
			return false;
		}
	}

	/**
	 * A placeholder holds no media of its own, only what a stream offered when
	 * it was probed. It yields to any real file, so its audio protects nothing.
	 */
	private isStreamingPlaceholder(file: { relativePath: string; isPlaceholder: boolean }): boolean {
		return file.isPlaceholder || extname(file.relativePath).toLowerCase() === '.strm';
	}

	/**
	 * An existing file for the audio guard. One that no scan or import has
	 * probed yet is probed when the guard needs it, for an automatic grab only:
	 * a grab the user picked is imported whatever it replaces.
	 */
	private guardedFile(
		kind: 'movie' | 'episode',
		file: { id: string; mediaInfo: ProbedMediaInfo },
		queueItem: typeof downloadQueue.$inferSelect
	) {
		return {
			id: file.id,
			mediaInfo: file.mediaInfo,
			probe: queueItem.isAutomatic ? () => probeLibraryFile(kind, file.id) : undefined
		};
	}

	/** What an automatic grab has to deliver, as it was taken for nothing else. */
	private languagesTakenFor(queueItem: typeof downloadQueue.$inferSelect): string[] {
		return queueItem.isAutomatic ? acquisitionService.languagesTakenFor(queueItem.id) : [];
	}

	private languageNames(tags: string[]): string {
		return [...new Set(tags.map(getLanguageName))].join(', ');
	}

	private joinReasons(...reasons: Array<string | undefined>): string | undefined {
		return reasons.filter(Boolean).join('; ') || undefined;
	}

	/** "the file has only English audio; the existing file with German audio was kept" */
	private describeRefusedFiles(losses: AudioLoss[]): string {
		const unproven = losses.filter((loss) => loss.unproven);
		if (unproven.length > 0) {
			const others = losses.filter((loss) => !loss.unproven);
			return [
				this.describeUnprovenFiles(unproven),
				...(others.length > 0 ? [this.describeRefusedFiles(others)] : [])
			].join('; ');
		}
		const incoming = this.languageNames(losses.flatMap((loss) => loss.incoming));
		const lost = this.languageNames(losses.flatMap((loss) => loss.lost));
		return losses.length === 1
			? `the file has only ${incoming} audio; the existing file with ${lost} ${AUDIO_KEPT_PHRASE}`
			: `the files have only ${incoming} audio; the existing files with ${lost} ${AUDIO_KEPT_PHRASE_PLURAL}`;
	}

	/** For files that do not have, or do not show, the language they were taken for. */
	private describeUnprovenFiles(losses: AudioLoss[]): string {
		const isKnown = losses.every((loss) => loss.incoming.length > 0);
		const audio = isKnown
			? `only ${this.languageNames(losses.flatMap((loss) => loss.incoming))} audio`
			: `no proven ${this.languageNames(losses.flatMap((loss) => loss.unproven ?? []))} audio`;
		return losses.length === 1
			? `the file has ${audio}; the existing file with its ${AUDIO_KEPT_PHRASE}`
			: `the files have ${audio}; the existing files with their ${AUDIO_KEPT_PHRASE_PLURAL}`;
	}

	/**
	 * A grab the user picked is imported even if it costs a wanted language.
	 * Say so in the activity log and return the text for the history.
	 */
	private reportManualLoss(worker: ImportWorker, losses: AudioLoss[]): string {
		const message =
			`Imported with only ${this.languageNames(losses.flatMap((loss) => loss.incoming))} audio` +
			` although the library had ${this.languageNames(losses.flatMap((loss) => loss.lost))} audio`;
		worker.log('warn', message);
		return message;
	}

	/**
	 * Leave a download alone, see arrivedSinceGrab(). Nothing in the library was
	 * touched and the download stays where it is. Terminal, so the poll does not
	 * take the row up again; "Retry import" still can.
	 */
	private async holdBackImport(
		queueItem: typeof downloadQueue.$inferSelect,
		worker: ImportWorker,
		result: ImportJobResult,
		/** Files of a pack that the audio guard refused as well. */
		refusedFiles: ImportResult[] = [],
		/** What else to say about the pack. */
		note?: string
	): Promise<void> {
		const held =
			`${HELD_BACK}, and the library got a newer file since it was grabbed. "Retry import"` +
			' tries it again and can replace that file';
		const losses = refusedFiles.flatMap((file) => file.audioLoss ?? []);
		const message = this.joinReasons(
			losses.length > 0 ? `${held}. Also refused: ${this.describeRefusedFiles(losses)}` : held,
			note
		)!;
		worker.log('warn', message);
		logger.info(
			{
				queueId: queueItem.id,
				title: queueItem.title,
				movieId: queueItem.movieId,
				seriesId: queueItem.seriesId
			},
			'Held back a download with no active record: the library has a newer file'
		);
		result.error = message;
		result.failureStage = 'transfer';
		result.failureReason = 'newer_library_file';
		await downloadMonitor.markFailed(queueItem.id, message, {
			terminalImport: true,
			heldBack: true
		});
	}

	/**
	 * End an automatic import of which every file was refused because it would
	 * have cost a wanted audio language. Nothing in the library was touched and
	 * the download is left where it is. Terminal: the same files cannot give a
	 * different answer.
	 *
	 * The release is blocklisted either way, or the next upgrade search, which
	 * judges by title, would download it again. `bad_release` is for a title
	 * that lied; an honest one gets the entry of a failed import.
	 */
	private async failRefusedImport(
		queueItem: typeof downloadQueue.$inferSelect,
		worker: ImportWorker,
		result: ImportJobResult,
		/** Files left alone for another reason: evidence for the verdict as well. */
		keptFiles: ImportResult[] = [],
		/** What else to say about the pack. */
		note?: string
	): Promise<void> {
		const losses = result.failedFiles.flatMap((file) => file.audioLoss ?? []);
		const episodeIds = result.failedFiles.flatMap((file) => file.episodeIds ?? []);
		const mislabelled = await this.blocklistMislabelledRelease(
			queueItem,
			worker,
			[...result.failedFiles, ...keptFiles].map((file) => file.refusedMediaInfo ?? null),
			episodeIds,
			losses
		);
		let message = mislabelled?.message;
		if (!message) {
			message =
				`Not imported: ${this.describeRefusedFiles(losses)}` +
				' - automatic searches will skip this release';
			worker.log('warn', message);
			this.blocklistForAudio(
				queueItem,
				'import_failed',
				message,
				ImportService.IMPORT_FAILURE_BLOCKLIST_HOURS
			);
		}
		logger.info(
			{
				queueId: queueItem.id,
				title: queueItem.title,
				movieId: queueItem.movieId,
				seriesId: queueItem.seriesId,
				losses
			},
			'Refused an import because of its audio languages'
		);

		const retry = await this.planRetry(queueItem, mislabelled, {
			countsAsFailure: true,
			episodeIds
		});
		result.error = this.joinReasons(message, retry?.message, note) ?? message;
		result.failureStage = 'transfer';
		result.failureReason = 'audio_language_loss';
		await downloadMonitor.markFailed(queueItem.id, result.error, { terminalImport: true });
		retry?.start?.();
	}

	/**
	 * Import a series/episode download
	 *
	 * @param queueItem - Queue item to import
	 * @param worker - Import worker for tracking
	 * @param importOptions - File detection options
	 * @param canMoveFiles - Whether files can be moved (false for seeding torrents)
	 */
	private async importSeries(
		queueItem: typeof downloadQueue.$inferSelect,
		worker: ImportWorker,
		importOptions: ImportableFileOptions,
		canMoveFiles: boolean
	): Promise<ImportJobResult> {
		// Sent after the verdict on the whole download, which belongs in them,
		// but also if a later step throws: the files are in the library by then.
		const notifications: ImportNotifications = { files: [] };
		try {
			return await this.importSeriesFiles(
				queueItem,
				worker,
				importOptions,
				canMoveFiles,
				notifications
			);
		} finally {
			for (const [index, file] of notifications.files.entries()) {
				// One notification per file; saying it once is enough.
				publishImport(index === 0 ? { ...file, note: notifications.note } : file);
			}
		}
	}

	private async importSeriesFiles(
		queueItem: typeof downloadQueue.$inferSelect,
		worker: ImportWorker,
		importOptions: ImportableFileOptions,
		canMoveFiles: boolean,
		notifications: ImportNotifications
	): Promise<ImportJobResult> {
		const result: ImportJobResult = {
			success: false,
			queueItemId: queueItem.id,
			importedFiles: [],
			failedFiles: [],
			totalSize: 0
		};

		// Get series info
		const [seriesData] = await db
			.select()
			.from(series)
			.where(eq(series.id, queueItem.seriesId!))
			.limit(1);

		if (!seriesData) {
			result.error = 'Series not found in library';
			await downloadMonitor.markFailed(queueItem.id, result.error, { terminalImport: true });
			return result;
		}

		worker.log('info', `Importing series: ${seriesData.title}`);

		// Get root folder
		const [rootFolder] = seriesData.rootFolderId
			? await db
					.select()
					.from(rootFolders)
					.where(eq(rootFolders.id, seriesData.rootFolderId))
					.limit(1)
			: [];

		if (!rootFolder) {
			result.error = 'Root folder not found';
			await downloadMonitor.markFailed(queueItem.id, result.error, { terminalImport: true });
			return result;
		}

		// Check if root folder is read-only
		if (rootFolder.readOnly) {
			result.error = 'Cannot import to read-only root folder';
			await downloadMonitor.markFailed(queueItem.id, result.error, { terminalImport: true });
			worker.log('error', 'Root folder is read-only, cannot import files');
			return result;
		}

		// Read before this import writes into the folder, see importEpisodeFile. The
		// path as the import writes below it: join() drops a `..`, readdir follows it.
		const libraryIsReadable = await isRootFolderAvailable(resolve(rootFolder.path));

		// Get download path
		const downloadPath = queueItem.outputPath || queueItem.clientDownloadPath;
		if (!downloadPath) {
			result.error = 'Download path not available';
			await downloadMonitor.markFailed(queueItem.id, result.error);
			return result;
		}

		// Check for dangerous/executable files (malware protection)
		const dangerousScan = await this.scanForDangerousFiles(downloadPath);
		if (dangerousScan.hasDangerousFiles) {
			const fileList = dangerousScan.dangerousFiles
				.map((f) => `${basename(f.path)} (${f.extension})`)
				.join(', ');
			result.error = `Caution: Found potentially dangerous files: ${fileList}`;
			logger.warn(
				{
					downloadPath,
					dangerousFiles: dangerousScan.dangerousFiles
				},
				'Rejecting import due to dangerous files'
			);
			const fault = await this.findDangerousReleaseFault(queueItem, downloadPath);
			if (fault) {
				result.dangerousFiles = dangerousScan.dangerousFiles;
				await this.failForReleaseFault(queueItem, fault, result, canMoveFiles, importOptions);
				return result;
			}
			await downloadMonitor.markFailed(queueItem.id, result.error, { terminalImport: true });
			worker.log('error', result.error);
			return result;
		}

		// Check minimum free space on the destination before transferring
		const minFreeGbSeries = importOptions.minimumFreeSpaceGb ?? 0;
		if (minFreeGbSeries > 0) {
			const hasSpace = await hasSufficientDiskSpace(rootFolder.path, minFreeGbSeries);
			if (!hasSpace) {
				const msg = `Insufficient disk space on destination: less than ${minFreeGbSeries} GB free`;
				result.error = msg;
				worker.log('error', msg);
				await downloadMonitor.markFailed(queueItem.id, msg);
				return result;
			}
		}

		// Find video files
		const videoFiles = await this.findImportableFiles(downloadPath, importOptions);

		if (videoFiles.length === 0) {
			if (await this.closeIfImportedBySibling(queueItem, worker, result)) {
				return result;
			}
			if (await this.stillWaitingForFiles(queueItem)) {
				await this.deferUntilFilesArrive(queueItem, 'Series import');
				result.error = 'Waiting for files to appear in the download folder';
				result.deferred = true;
				return result;
			}
			const fault = await this.findEmptyReleaseFault(queueItem, downloadPath);
			// Archives next to a disc are not what keeps it from being imported.
			if (
				fault?.fault !== 'disc_structure' &&
				(await this.failIfArchiveOnly(queueItem, downloadPath, result))
			) {
				return result;
			}
			if (fault) {
				await this.failForReleaseFault(queueItem, fault, result, canMoveFiles, importOptions);
				return result;
			}
			result.error = 'No video files found in download';
			await downloadMonitor.markFailed(queueItem.id, result.error);
			return result;
		}

		// Check for user-configured blocked video extensions
		const blockedExtCheck = await this.checkBlockedVideoExtensions(
			videoFiles,
			rootFolder.blockedVideoExtensions,
			queueItem
		);
		if (blockedExtCheck) {
			result.error = blockedExtCheck;
			await downloadMonitor.markFailed(queueItem.id, result.error, { terminalImport: true });
			worker.log('error', result.error);
			return result;
		}

		worker.setTotalFiles(videoFiles.length);

		// Per-acquisition retirement tracking (multi-file imports only).
		const deferRetirement = videoFiles.length > 1;
		const deferredEpisodeIds = new Set<string>();
		const deferredImportedFileIds = new Set<string>();

		// Process each video file
		const importedFileIds: string[] = [];
		// Left alone because nobody monitors their episodes or the library has a
		// file that is as good. No failures: a pack is judged as if it did not
		// have them.
		const keptFiles: ImportResult[] = [];

		// What the library had before this download was grabbed, for the check of
		// what it brought below. A file that came later is what an earlier try of
		// the same download imported, or it got there while the download ran, and
		// the download is not judged by it. Without both dates nothing is known.
		// Read before the first file is tried: a file that is skipped gets today's
		// date on its row.
		const grabbedAt = Date.parse(queueItem.addedAt ?? '');
		const libraryFiles = await db
			.select({
				id: episodeFiles.id,
				dateAdded: episodeFiles.dateAdded,
				episodeIds: episodeFiles.episodeIds
			})
			.from(episodeFiles)
			.where(eq(episodeFiles.seriesId, seriesData.id));
		const ownedBeforeGrab = libraryFiles.filter(
			(file) => Date.parse(file.dateAdded ?? '') <= grabbedAt
		);
		const ownedBeforeGrabIds = new Set(ownedBeforeGrab.map((file) => file.id));
		const episodesBeforeGrab = new Set(ownedBeforeGrab.flatMap((file) => file.episodeIds ?? []));

		for (const videoFile of videoFiles) {
			try {
				const resolvedFile = await this.resolveImportFile(videoFile, downloadPath, importOptions);
				if (!resolvedFile) {
					const errorMessage = 'Source file not found';
					result.failedFiles.push({
						success: false,
						sourcePath: videoFile.path,
						error: errorMessage
					});
					worker.fileProcessed(basename(videoFile.path), false, errorMessage);
					logger.warn(
						{
							seriesId: seriesData.id,
							seriesTitle: seriesData.title,
							sourcePath: videoFile.path,
							error: errorMessage
						},
						'Failed to import episode file'
					);
					continue;
				}

				const importResult = await this.importEpisodeFile(
					resolvedFile,
					seriesData,
					rootFolder,
					queueItem,
					canMoveFiles,
					worker,
					importOptions,
					deferRetirement,
					notifications.files,
					deferredImportedFileIds,
					libraryIsReadable
				);

				if (importResult.success) {
					result.importedFiles.push(importResult);
					result.totalSize += resolvedFile.size;
					if (importResult.fileId) {
						importedFileIds.push(importResult.fileId);
						deferredImportedFileIds.add(importResult.fileId);
					}
					if (importResult.episodeIds) {
						for (const episodeId of importResult.episodeIds) {
							deferredEpisodeIds.add(episodeId);
						}
					}
					worker.fileProcessed(basename(resolvedFile.path), true);
					if (importResult.wasUpgrade) {
						worker.upgrade(
							'previous version',
							basename(importResult.destPath || resolvedFile.path)
						);
					}
				} else if (importResult.notMonitored || importResult.notUpgrade) {
					keptFiles.push(importResult);
					worker.log('info', `Left alone: ${basename(videoFile.path)} - ${importResult.error}`);
				} else {
					result.failedFiles.push(importResult);
					worker.fileProcessed(basename(videoFile.path), false, importResult.error);
					logger.warn(
						{
							seriesId: seriesData.id,
							seriesTitle: seriesData.title,
							sourcePath: importResult.sourcePath,
							error: importResult.error
						},
						'Failed to import episode file'
					);
				}
			} catch (error) {
				const errorMessage = error instanceof Error ? error.message : String(error);
				result.failedFiles.push({
					success: false,
					sourcePath: videoFile.path,
					error: errorMessage
				});
				worker.fileProcessed(basename(videoFile.path), false, errorMessage);
				logger.error(
					{
						seriesId: seriesData.id,
						seriesTitle: seriesData.title,
						sourcePath: videoFile.path,
						error: errorMessage
					},
					'Exception while importing episode file'
				);
			}
		}

		// Consider success if at least one file imported
		result.success = result.importedFiles.length > 0;

		// A file refused by the audio guard is a decision, not a failure: its
		// episodes keep the file they have.
		const refusedFiles = result.failedFiles.filter((file) => file.audioLoss);
		const refusedEpisodeIds = refusedFiles.flatMap((file) => file.episodeIds ?? []);
		const nothingFailed = refusedFiles.length === result.failedFiles.length;
		// Files with no episode in the library are not a transfer failure: dev
		// cleaned their download folder once the rest was imported. They stay
		// listed in the history entry, but do not count as reasons to keep it.
		const unmatchedFiles = result.failedFiles.filter((file) => file.noMatchingEpisode);
		const failedOtherwise = result.failedFiles.filter((file) => !file.noMatchingEpisode);

		const notUpgradeFiles = keptFiles.filter((file) => file.notUpgrade);
		const notMonitoredFiles = keptFiles.filter((file) => file.notMonitored);
		const describeKept = (files: ImportResult[], why: string) =>
			files.length > 0
				? `${files.length} of ${videoFiles.length} files not imported: ${why}: ` +
					files.map((file) => basename(file.sourcePath)).join(', ')
				: undefined;
		let keptMessage = this.joinReasons(
			describeKept(notUpgradeFiles, 'no upgrade for the library files of their episodes'),
			describeKept(notMonitoredFiles, 'their episodes are not monitored and already have a file')
		);
		// The next search would count the gain of these files once more, whichever
		// indexer offers the release.
		const hasKeptGain = notUpgradeFiles.some((file) => file.keptGain);
		if (hasKeptGain) {
			keptMessage += ' - automatic searches will skip this release';
			this.blocklistForAudio(
				{ ...queueItem, indexerId: null },
				'bad_release',
				keptMessage!,
				ImportService.UNDELIVERED_SCOPE_BLOCKLIST_HOURS
			);
		}
		if (keptMessage) worker.log('info', keptMessage);

		// Held back for a newer library file: a decision too, see importMovie.
		const heldFiles = result.failedFiles.filter((file) => file.heldBack);
		if (
			!result.success &&
			heldFiles.length > 0 &&
			failedOtherwise.every((file) => file.heldBack || file.audioLoss)
		) {
			await this.holdBackImport(queueItem, worker, result, refusedFiles, keptMessage);
			return result;
		}

		if (refusedFiles.length > 0 && nothingFailed && !result.success) {
			await this.failRefusedImport(queueItem, worker, result, keptFiles, keptMessage);
			return result;
		}

		let refusedMessage: string | undefined;
		if (refusedFiles.length > 0) {
			refusedMessage =
				`${refusedFiles.length} of ${videoFiles.length} files not imported: ` +
				this.describeRefusedFiles(refusedFiles.flatMap((file) => file.audioLoss ?? []));
			worker.log('warn', refusedMessage);
		}

		// Per-acquisition retirement (multi-file imports): retire old files once
		// every file was tried, computed against the union of episode ids the
		// IMPORTED files cover. A pack replaced by two single-episode files
		// retires here. A failed file adds no episode to that union, so what the
		// library holds for its episode stays, and it must not hold back the
		// others: a pack often has files the library has no episode for (a season
		// counted differently, creditless openings), and keeping every old file
		// for them left the whole season twice in the library. A file refused by
		// the audio guard adds none either.
		if (deferRetirement && deferredEpisodeIds.size > 0) {
			await this.retireFullyCoveredEpisodeFiles(
				seriesData,
				[...deferredEpisodeIds],
				deferredImportedFileIds,
				importOptions?.recycleEnabled,
				result.importedFiles[0]?.destPath ?? downloadPath
			);
		}

		// Delivery-vs-scope guard (#653): a grab scoped to specific episodes can
		// complete "successfully" while none of its files is one of them: each
		// mapped to an episode already in the library, or to no library episode
		// at all - e.g. an S01-named cour pack grabbed for the missing E13+ tail
		// of a season. Without this check the queue
		// item closes as imported, the targeted episodes stay missing, and the
		// next missing-content search re-grabs the identical release forever.
		//
		// An automatic pack is grabbed for every aired episode of the season. Once
		// files of unmonitored episodes were left alone, only the monitored ones
		// say whether it brought what it was wanted for.
		let targetedEpisodeIds = queueItem.episodeIds ?? [];
		if (keptFiles.length > 0) {
			const unmonitored = await findUnmonitoredEpisodes(targetedEpisodeIds);
			targetedEpisodeIds = targetedEpisodeIds.filter((id) => !unmonitored.has(id));
		}
		const nothingButKept = !result.success && keptFiles.length > 0 && failedOtherwise.length === 0;
		const deliveredAnyTargetEpisode = targetedEpisodeIds.some(
			(id) => deferredEpisodeIds.has(id) || refusedEpisodeIds.includes(id)
		);
		let undeliveredScopeMessage: string | undefined;
		let searchForUndelivered: (() => void) | undefined;
		// A file that failed for a real reason may hold a wanted episode, so the
		// release is not judged then. A file without an episode in the library can
		// deliver none: the same release would end the same way next time.
		if (
			(result.success || nothingButKept) &&
			failedOtherwise.length === refusedFiles.length &&
			targetedEpisodeIds.length > 0 &&
			!deliveredAnyTargetEpisode
		) {
			undeliveredScopeMessage =
				(notUpgradeFiles.length > 0
					? 'Release has nothing that the library needs for'
					: 'Release did not contain any of') +
				` the ${targetedEpisodeIds.length} requested episodes` +
				` (${result.importedFiles.length + refusedFiles.length + keptFiles.length} file(s) mapped to episodes already in the library)` +
				' - automatic searches will skip this release';
			worker.log('warn', undeliveredScopeMessage);
			logger.warn(
				{
					queueId: queueItem.id,
					seriesId: seriesData.id,
					title: queueItem.title,
					targetedEpisodes: targetedEpisodeIds.length,
					importedFiles: result.importedFiles.length
				},
				'Acquisition delivered none of the targeted episodes - blocklisting release (#653)'
			);
			// Only automatic acquisitions are auto-blocklisted: the release
			// demonstrably cannot satisfy this scope, and interactive grabs
			// stay under the user's control.
			if (queueItem.isAutomatic) {
				try {
					blocklistService.addToBlocklist(
						{
							title: queueItem.title,
							infoHash: queueItem.infoHash ?? undefined,
							// This entry takes the place of the one for a kept gain.
							indexerId: (hasKeptGain ? null : queueItem.indexerId) ?? undefined,
							size: queueItem.size ?? undefined,
							protocol: queueItem.protocol
						},
						{
							seriesId: seriesData.id,
							episodeIds: targetedEpisodeIds,
							reason: 'bad_release',
							message: undeliveredScopeMessage,
							expiresInHours: ImportService.UNDELIVERED_SCOPE_BLOCKLIST_HOURS
						}
					);
					// What it did contain is imported, so there is no job to remove;
					// the wanted episodes are searched for again.
					if (await isImportRecoveryEnabled()) {
						const recovery = await downloadMonitor.startImportRecovery(queueItem, {
							removeJob: false,
							deleteFiles: false
						});
						if (recovery.started) searchForUndelivered = recovery.search;
						undeliveredScopeMessage += recovery.started
							? ', searching for another release'
							: `, no other release searched: ${recovery.reason}`;
					}
				} catch (blocklistError) {
					logger.warn(
						{
							queueId: queueItem.id,
							title: queueItem.title,
							err: blocklistError
						},
						'Failed to blocklist release that delivered none of the targeted episodes'
					);
				}
			}
		}

		// A failed file may hold the promised language, so the verdict needs all
		// of them. A refused file was probed and counts as evidence.
		// A release blocklisted for its scope needs no second verdict.
		let mislabelled: MislabelVerdict | undefined;
		if (result.success && nothingFailed && !undeliveredScopeMessage) {
			try {
				const importedFiles = await db
					.select({ mediaInfo: episodeFiles.mediaInfo })
					.from(episodeFiles)
					.where(inArray(episodeFiles.id, importedFileIds));
				mislabelled = await this.blocklistMislabelledRelease(
					queueItem,
					worker,
					[
						...importedFiles.map((file) => file.mediaInfo),
						...[...refusedFiles, ...keptFiles].map((file) => file.refusedMediaInfo ?? null)
					],
					[...deferredEpisodeIds, ...refusedEpisodeIds]
				);
			} catch (error) {
				// The files are in the library: this check must not fail the import.
				logger.warn(
					{ queueId: queueItem.id, title: queueItem.title, err: error },
					'Failed to check the audio claim of an imported release'
				);
			}
		}

		// Nothing in the library was touched and the download stays where it is.
		// Terminal, as for a newer library file: the poll does not take the row up
		// again, and the release did not fail.
		if (nothingButKept) {
			result.error = this.joinReasons(
				undeliveredScopeMessage,
				notMonitoredFiles.length > 0 ? `${keptMessage}. ${RETRY_WHEN_MONITORED}` : keptMessage
			)!;
			result.failureStage = 'transfer';
			result.failureReason = notUpgradeFiles.length > 0 ? 'not_upgrade' : 'not_monitored';
			await downloadMonitor.markFailed(queueItem.id, result.error, {
				terminalImport: true,
				heldBack: true
			});
			searchForUndelivered?.();
			return result;
		}

		let heldMessage: string | undefined;
		if (result.success && heldFiles.length > 0) {
			heldMessage =
				`${heldFiles.length} of ${videoFiles.length} files not imported:` +
				' the library got a newer file for their episodes since this download was grabbed: ' +
				heldFiles.map((file) => basename(file.sourcePath)).join(', ');
			worker.log('warn', heldMessage);
		}

		// An automatic download has brought nothing when each of its files is a
		// copy of one the library had before the grab. The upgrade search takes a
		// pack for every aired episode of the season, so the episodes it cannot
		// improve are requested as well, and such a pack would be taken each time
		// it comes again. Asked last: a verdict on the scope or the audio says
		// more, and a refused or held file, or one that failed for a real reason,
		// leaves the release to its check. The name of a copy can cover an episode
		// that had no file: that episode has one now, which is something new.
		const wasThereBeforeGrab = (file: ImportResult) =>
			file.transferMode === 'skip-duplicate' &&
			ownedBeforeGrabIds.has(file.fileId ?? '') &&
			(file.episodeIds ?? []).every((id) => episodesBeforeGrab.has(id));
		if (
			result.success &&
			queueItem.isAutomatic &&
			targetedEpisodeIds.length > 0 &&
			failedOtherwise.length === 0 &&
			!undeliveredScopeMessage &&
			!mislabelled &&
			result.importedFiles.every(wasThereBeforeGrab)
		) {
			undeliveredScopeMessage =
				`Release had nothing new for the ${targetedEpisodeIds.length} requested episodes` +
				` (${result.importedFiles.length} file(s) mapped to episodes already in the library)` +
				' - automatic searches will skip this release';
			worker.log('warn', undeliveredScopeMessage);
			logger.warn(
				{
					queueId: queueItem.id,
					seriesId: seriesData.id,
					title: queueItem.title,
					importedFiles: result.importedFiles.length
				},
				'Acquisition brought only files the library already had - blocklisting release'
			);
			try {
				blocklistService.addToBlocklist(
					{
						title: queueItem.title,
						infoHash: queueItem.infoHash ?? undefined,
						indexerId: queueItem.indexerId ?? undefined,
						size: queueItem.size ?? undefined,
						protocol: queueItem.protocol
					},
					{
						seriesId: seriesData.id,
						episodeIds: targetedEpisodeIds,
						reason: 'bad_release',
						message: undeliveredScopeMessage,
						expiresInHours: ImportService.UNDELIVERED_SCOPE_BLOCKLIST_HOURS
					}
				);
			} catch (blocklistError) {
				logger.warn(
					{ queueId: queueItem.id, title: queueItem.title, err: blocklistError },
					'Failed to blocklist release that brought nothing new'
				);
			}
		}

		if (result.success) {
			// The refused episodes keep the file that made the search pick this
			// release, so the next upgrade search would download it once more.
			// Same entry as for a release of which every file was refused.
			if (refusedMessage && !undeliveredScopeMessage && !mislabelled) {
				refusedMessage += ' - automatic searches will skip this release';
				this.blocklistForAudio(
					queueItem,
					'import_failed',
					refusedMessage,
					ImportService.IMPORT_FAILURE_BLOCKLIST_HOURS
				);
			}
			const retry = await this.planRetry(queueItem, mislabelled, {
				countsAsFailure: false,
				episodeIds: [...deferredEpisodeIds, ...refusedEpisodeIds]
			});
			const manualLosses = result.importedFiles.flatMap((file) => file.audioLoss ?? []);
			const statusReason = this.joinReasons(
				undeliveredScopeMessage ?? mislabelled?.message,
				refusedMessage,
				heldMessage,
				keptMessage,
				retry?.message,
				manualLosses.length > 0 ? this.reportManualLoss(worker, manualLosses) : undefined
			);
			notifications.note = statusReason;

			// Mark as imported (protocol determines if it shows as 'seeding-imported' or 'imported').
			// A single imported file is referenced directly; a multi-file batch
			// (season pack) reports the series folder instead of an arbitrary one
			// of its files, which would otherwise read as "imported to
			// episode 1" even when every episode imported successfully.
			const importedPath =
				result.importedFiles.length === 1
					? (result.importedFiles[0]?.destPath ?? downloadPath)
					: join(rootFolder.path, seriesData.path);
			const representativeImport = result.importedFiles.find((file) => file.success);
			await downloadMonitor.markImported(
				queueItem.id,
				importedPath,
				queueItem.protocol as 'torrent' | 'usenet'
			);

			// For usenet downloads, the source folder is deleted below (no seeding needed)
			// Skip when symlink mode is active; the library symlinks point at the source, so deleting it would break them
			// Skip when canMoveFiles=false; user has configured copy mode and wants to keep the source
			const usenetSource =
				queueItem.protocol === 'usenet' &&
				canMoveFiles &&
				importOptions?.effectiveImportMode !== ImportMode.Symlink
					? queueItem.outputPath
					: null;

			// A pack that imported only in part still closes as imported, and the
			// files that really failed exist nowhere but in the download folder.
			// Deleting it would lose them for good, so it is kept and the history
			// entry says what was left where. Files without a matching episode are
			// not such a loss: as before, the folder goes, and the entry lists them.
			let partialImportMessage: string | undefined;
			if (result.failedFiles.length > 0) {
				const keptFolder =
					usenetSource && failedOtherwise.length > 0
						? `download folder kept: ${usenetSource}`
						: undefined;
				const realFailureCount = failedOtherwise.length - refusedFiles.length - heldFiles.length;
				let message: string | undefined;
				if (realFailureCount > 0) {
					message =
						`Imported ${result.importedFiles.length} of ${videoFiles.length} video files;` +
						` ${realFailureCount} could not be imported` +
						(keptFolder ? ` - ${keptFolder}` : '');
				} else if (keptFolder) {
					message = keptFolder;
				}
				if (unmatchedFiles.length > 0) {
					const names = unmatchedFiles.map((file) => basename(file.sourcePath)).join(', ');
					const note = `${unmatchedFiles.length} had no matching episode: ${names}`;
					message = message
						? `${message}; ${note}`
						: `Imported ${result.importedFiles.length} of ${videoFiles.length} video files; ${note}`;
				}
				partialImportMessage = message;
				if (partialImportMessage) worker.log('warn', partialImportMessage);
				logger.warn(
					{
						queueId: queueItem.id,
						seriesId: seriesData.id,
						title: queueItem.title,
						importedCount: result.importedFiles.length,
						failedCount: result.failedFiles.length,
						keptSourcePath: keptFolder ? usenetSource : undefined
					},
					keptFolder
						? 'Partial import - keeping the usenet source'
						: 'Partial import - some files could not be imported'
				);
			}

			const leftDisc = usenetSource && (await this.describeLeftDisc(usenetSource, true));
			if (leftDisc) {
				const note = `${leftDisc} - download folder kept: ${usenetSource}`;
				worker.log('warn', note);
				partialImportMessage = this.joinReasons(partialImportMessage, note);
			}

			const { note: sharedSource, content: sourceContent } =
				usenetSource && failedOtherwise.length === 0 && !leftDisc
					? await this.describeSharedSource(
							queueItem,
							usenetSource,
							result.importedFiles,
							importOptions.jobName
						)
					: {};
			if (sharedSource) {
				worker.log('warn', sharedSource);
				partialImportMessage = this.joinReasons(partialImportMessage, sharedSource);
			}

			// Create history record
			await this.createHistoryRecord(queueItem, 'imported', {
				importedPath,
				episodeFileIds: importedFileIds,
				title: representativeImport?.sceneName,
				releaseGroup: representativeImport?.releaseGroup,
				quality: representativeImport?.quality,
				transferMode: representativeImport?.transferMode,
				importedFiles: result.importedFiles,
				// The note about a partial import is not part of the notification: it
				// names a folder on the server.
				statusReason: this.joinReasons(statusReason, partialImportMessage)
			});
			searchForUndelivered?.();

			retry?.start?.();

			logger.info(
				{
					seriesId: seriesData.id,
					title: seriesData.title,
					importedCount: result.importedFiles.length,
					failedCount: result.failedFiles.length
				},
				'Series episodes imported'
			);

			// Trigger subtitle search for each imported episode asynchronously
			if (importedFileIds.length > 0) {
				this.triggerSubtitleSearchForEpisodeFiles(importedFileIds).catch((err) => {
					logger.warn(
						{
							seriesId: seriesData.id,
							error: err instanceof Error ? err.message : String(err)
						},
						'[ImportService] Failed to trigger subtitle search for episodes'
					);
				});
			}

			// Only once every candidate file is in the library, or only files with
			// no library episode failed (as before: those are not kept)
			if (usenetSource && failedOtherwise.length === 0 && !leftDisc && !sharedSource) {
				this.cleanupUsenetSource(usenetSource, sourceContent).catch((err) => {
					logger.warn(
						{
							outputPath: queueItem.outputPath,
							error: err instanceof Error ? err.message : String(err)
						},
						'[ImportService] Failed to cleanup usenet source'
					);
				});
			}
		} else {
			const fault = await this.findWrongEpisodesFault(
				queueItem,
				seriesData,
				downloadPath,
				result.failedFiles
			);
			if (fault) {
				await this.failForReleaseFault(queueItem, fault, result, canMoveFiles, importOptions);
				return result;
			}
			result.error = this.joinReasons(
				'Failed to import any episodes',
				refusedMessage,
				keptMessage
			)!;
			await downloadMonitor.markFailed(queueItem.id, result.error);
		}

		return result;
	}

	/**
	 * Import a single episode file
	 */
	private resolveEpisodeIdentifierWithFallback(
		videoFilePath: string,
		queueItem: Pick<typeof downloadQueue.$inferSelect, 'title' | 'seasonNumber'>,
		seriesType: 'standard' | 'anime' | 'daily'
	): { identifiers: ResolvedTvEpisodeIdentifier[] } | null {
		const result = resolveEpisodeIdentifierWithFallbackShared(
			videoFilePath,
			{
				title: queueItem.title,
				seasonNumber: queueItem.seasonNumber
			},
			seriesType
		);

		if (!result) {
			return null;
		}

		if (result.source !== 'file') {
			logger.info(
				{
					sourcePath: videoFilePath,
					fallbackSource: result.source,
					fallbackToken: result.stem
				},
				'[ImportService] Resolved episode identifier from fallback context'
			);
		}

		return { identifiers: result.identifiers };
	}

	private async importEpisodeFile(
		videoFile: { path: string; size: number },
		seriesData: typeof series.$inferSelect,
		rootFolder: typeof rootFolders.$inferSelect,
		queueItem: typeof downloadQueue.$inferSelect,
		canMoveFiles: boolean,
		worker: ImportWorker,
		importOptions?: ImportableFileOptions,
		/**
		 * Multi-file acquisitions defer retirement to a per-acquisition pass
		 * after every file imported (see retireFullyCoveredEpisodeFiles):
		 * retiring a pack on the first file of a multi-file acquisition could
		 * destroy episodes the later files have not delivered yet.
		 */
		deferRetirement = false,
		/** Receives the notification about the import, for the caller to send. */
		notifications: ImportNotification[] = [],
		/** Files this run has put in the library: never a reason to hold one back. */
		ownFileIds: ReadonlySet<string> = new Set(),
		/** Whether a file that is missing can be believed, see isRootFolderAvailable(). */
		libraryIsReadable = true
	): Promise<ImportResult> {
		const normalizedSeriesType =
			seriesData.seriesType === 'anime' || seriesData.seriesType === 'daily'
				? seriesData.seriesType
				: 'standard';

		// Parse episode info from filename/release context (fallbacks handle obfuscated basenames).
		const resolved = this.resolveEpisodeIdentifierWithFallback(
			videoFile.path,
			{
				title: queueItem.title,
				seasonNumber: queueItem.seasonNumber
			},
			normalizedSeriesType
		);

		const seriesEpisodes = await db
			.select()
			.from(episodes)
			.where(eq(episodes.seriesId, seriesData.id));

		// The file's own title candidates: its stem, plus the parent folder when
		// that folder is not the series folder itself. Both the cumulative
		// absolute fallback and the season-0 title fallback treat them as
		// evidence, so they are built once here.
		const fileStem = getMediaParseStem(videoFile.path);
		const parentFolder = basename(dirname(videoFile.path));
		const seriesFolderName = basename(join(rootFolder.path, seriesData.path));
		const fileTitles =
			parentFolder && parentFolder !== seriesFolderName ? [fileStem, parentFolder] : [fileStem];

		// A file may name its episode two ways ("Show - 29 (S02E01)"): the
		// show-wide number and the season/episode the release group split at.
		// Libraries do not agree on where that split lands, so try every claim
		// the name makes instead of failing the file on the first one.
		const matched = resolved
			? matchEpisodesForIdentifiers(
					seriesEpisodes,
					{
						title: queueItem.title,
						seasonNumber: queueItem.seasonNumber,
						episodeIds: queueItem.episodeIds
					},
					resolved.identifiers,
					{ fileTitles }
				)
			: null;

		let matchingEpisodes: Array<typeof episodes.$inferSelect> = matched?.episodes ?? [];
		if (matched && resolved && matched.identifier !== resolved.identifiers[0]) {
			logger.info(
				{
					sourcePath: videoFile.path,
					secondaryNumbering: matched.identifier.numbering,
					primaryNumbering: resolved.identifiers[0].numbering
				},
				"[ImportService] Matched on the file's secondary numbering claim"
			);
		}

		// A file with no episode number at all can still name a season-0
		// special by title ("… - The Blind Alchemist", "… - Whispers of
		// Dawn"). The on-disk scan has matched those against the library's
		// specials for years; a finished download had no equivalent, so a
		// grabbed special died as "Could not parse episode info from
		// filename" and never reached the library.
		if (matchingEpisodes.length === 0) {
			const titleMatch = matchSpecialEpisodeByTitle(
				seriesEpisodes,
				fileTitles,
				parseRelease(fileStem).year ?? null,
				seriesData.title
			);
			if (titleMatch) {
				matchingEpisodes = [titleMatch.episode];
				logger.info(
					{
						sourcePath: videoFile.path,
						season: titleMatch.episode.seasonNumber,
						episode: titleMatch.episode.episodeNumber,
						method: titleMatch.method,
						position: titleMatch.position,
						coverage: titleMatch.coverage,
						candidate: titleMatch.candidate
					},
					'[ImportService] Matched a numberless file to a season-0 special by title'
				);
			}
		}

		if (matchingEpisodes.length === 0) {
			return {
				success: false,
				sourcePath: videoFile.path,
				error: resolved
					? 'Could not match imported file to an episode in the library'
					: 'Could not parse episode info from filename',
				unmatchedEpisode: resolved !== null,
				noMatchingEpisode: true
			};
		}

		const seasonNum = matchingEpisodes[0].seasonNumber;
		const episodeNums = matchingEpisodes.map((episode) => episode.episodeNumber);
		const episodeIds = matchingEpisodes.map((episode) => episode.id);
		const firstEpisode = matchingEpisodes[0];
		const absoluteNumber =
			firstEpisode?.absoluteEpisodeNumber ??
			this.getFallbackAbsoluteEpisodeNumber(seriesEpisodes, firstEpisode?.id);

		// Build destination path
		const seriesFolder = join(rootFolder.path, seriesData.path);

		const allowStrmProbe = seriesData.scoringProfileId !== 'streamer';
		const mediaInfo = await mediaInfoService.extractMediaInfo(videoFile.path, { allowStrmProbe });
		// See importMovie: an unreadable file is a failed file, never an import.
		const probeFailure = this.getMediaProbeFailure(videoFile.path, mediaInfo);
		if (probeFailure) return probeFailure;

		// Check for existing files covering these episodes (upgrade scenario).
		// Hoisted ahead of the transfer so the content-identity guard (#598)
		// below can decide whether to skip it before anything touches disk.
		const existingFiles = await db
			.select()
			.from(episodeFiles)
			.where(eq(episodeFiles.seriesId, seriesData.id));

		// Season premiere year for `{SeasonYear}`: stored season air date, then the
		// season's earliest episode, then the episode being imported.
		const seasonYear = await resolveSeasonYear({
			seriesId: seriesData.id,
			seasonNumber: seasonNum,
			fallbackAirDate: firstEpisode?.airDate ?? undefined
		});

		const destFileName = await this.buildEpisodeFileName(
			seriesData,
			seasonNum,
			episodeNums,
			videoFile.path,
			queueItem,
			firstEpisode?.title ?? undefined,
			absoluteNumber,
			firstEpisode?.airDate ?? undefined,
			mediaInfo,
			seasonYear
		);
		let relativePath = recordedSpelling(
			existingFiles,
			this.buildEpisodeRelativePath(seriesData.seasonFolder ?? true, seasonNum, destFileName, {
				title: seriesData.title,
				originalTitle: seriesData.originalTitle ?? undefined,
				year: seriesData.year ?? undefined,
				tmdbId: seriesData.tmdbId,
				tvdbId: seriesData.tvdbId ?? undefined,
				imdbId: seriesData.imdbId ?? undefined,
				seasonNumber: seasonNum,
				seasonYear
			})
		);
		let destPath = join(seriesFolder, relativePath);

		// Content-identity guard (#598): see importMovie for the full
		// rationale. Reuse the existing row's path instead of transferring
		// a byte-identical duplicate. Restricted to files that already cover
		// one of THIS file's episodes - infoHash is release-level, not
		// file-level, and identical across every file of a multi-episode
		// acquisition, so without this an unrelated episode from the same
		// batch would be misread as a duplicate and have its row's
		// episodeIds clobbered onto this file's episode (issue #637).
		// As in importMovie, the matching row's file has to be on disk.
		const isStrmFile = extname(videoFile.path).toLowerCase() === '.strm';
		const duplicateOf = await firstMatchOnDisk(
			existingFiles.filter(
				(file) =>
					file.episodeIds?.some((id) => episodeIds.includes(id)) &&
					contentAlreadyPresent(file, queueItem.infoHash, videoFile.size, mediaInfo, isStrmFile)
			),
			seriesFolder,
			worker,
			{ seriesId: seriesData.id, queueId: queueItem.id }
		);
		if (duplicateOf) {
			relativePath = duplicateOf.relativePath;
			destPath = join(seriesFolder, relativePath);
		}

		// Compared with every file that covers one of these episodes: which of
		// them is retired may only be decided after the last file of a pack.
		const filesOfEpisodes = existingFiles.filter(
			(file) =>
				!this.isStreamingPlaceholder(file) &&
				(file.relativePath === relativePath ||
					file.episodeIds?.some((id) => episodeIds.includes(id)))
		);
		const isFromElsewhere = (file: (typeof existingFiles)[number]) =>
			!ownFileIds.has(file.id) && !isOwnLeftover(queueItem, file, relativePath, videoFile.size);

		// A scan can list an old file just like a leftover. Only one that was added
		// after the grab can come from this download.
		const grabbedAt = Date.parse(queueItem.addedAt ?? '');
		const wasThereBefore = (file: (typeof existingFiles)[number]) =>
			!ownFileIds.has(file.id) && !(Date.parse(file.dateAdded ?? '') > grabbedAt);

		// A row can outlive its file, and then the download has the only copy. A
		// share that is not mounted looks the same, and there the rows are believed.
		const presentFiles: typeof existingFiles = [];
		for (const file of filesOfEpisodes) {
			if (!isFromElsewhere(file) && !wasThereBefore(file)) continue;
			const isThere = await libraryFileIsThere(join(seriesFolder, file.relativePath));
			if (isThere || !libraryIsReadable) presentFiles.push(file);
		}
		// Every episode of the file needs one: left alone or left out, a file that
		// also brings an episode without a file would go with the download folder.
		// In a folder that cannot be read the rows are all there is: importing
		// there would cost the row of a file that is on the share.
		const bringsEpisode =
			libraryIsReadable &&
			!episodeIds.every((id) => presentFiles.some((file) => file.episodeIds?.includes(id)));

		// Also when the library has this very file: its row would be written anew.
		if (
			keepsUnmonitoredFiles(queueItem) &&
			presentFiles.length > 0 &&
			!bringsEpisode &&
			(await findUnmonitoredEpisodes(episodeIds)).size === episodeIds.length
		) {
			return {
				success: false,
				sourcePath: videoFile.path,
				episodeIds,
				error: 'not monitored, and the library already has a file',
				notMonitored: true,
				refusedMediaInfo: mediaInfo
			};
		}

		const filesAtStake = filesOfEpisodes.filter((file) => file.id !== duplicateOf?.id);
		const othersAtStake = filesAtStake.filter(isFromElsewhere);
		if (arrivedSinceGrab(queueItem, othersAtStake)) {
			return {
				success: false,
				sourcePath: videoFile.path,
				episodeIds,
				error: 'The library got a newer file for this episode since the download was grabbed',
				heldBack: true
			};
		}

		const upgrade =
			keepsUnmonitoredFiles(queueItem) &&
			!bringsEpisode &&
			!acquisitionService.wasForced(queueItem.id)
				? await checkEpisodeUpgrade(
						seriesData,
						{
							title: queueItem.title,
							path: videoFile.path,
							mediaInfo,
							size: videoFile.size,
							protocol: queueItem.protocol,
							episodeIds,
							duplicateOf: duplicateOf?.id
						},
						presentFiles
					)
				: undefined;

		// Audio guard, see importMovie. It comes first: it also judges the release.
		const audioLoss = await findLostAudio({
			mediaType: 'series',
			itemId: seriesData.id,
			isAutomatic: Boolean(queueItem.isAutomatic),
			existing: filesAtStake.map((file) => this.guardedFile('episode', file, queueItem)),
			incoming: mediaInfo,
			takenFor: [
				...new Set([...this.languagesTakenFor(queueItem), ...(upgrade?.languagesToProve ?? [])])
			]
		});
		if (audioLoss && queueItem.isAutomatic) {
			return {
				success: false,
				sourcePath: videoFile.path,
				episodeIds,
				error: this.describeRefusedFiles([audioLoss]),
				audioLoss,
				refusedMediaInfo: mediaInfo
			};
		}
		if (upgrade?.keptReason) {
			return {
				success: false,
				sourcePath: videoFile.path,
				episodeIds,
				error: `no upgrade for the library file: ${upgrade.keptReason}`,
				notUpgrade: true,
				keptGain: upgrade.keptGain,
				refusedMediaInfo: mediaInfo
			};
		}

		let transferResult: TransferResult;
		if (duplicateOf) {
			logger.info(
				{ seriesId: seriesData.id, queueId: queueItem.id, existingFileId: duplicateOf.id },
				'Skipping transfer - identical content already in the library (#598)'
			);
			worker.log('info', `Already in library as ${basename(destPath)} - skipping transfer`);
			transferResult = {
				success: true,
				sourcePath: videoFile.path,
				destPath,
				mode: 'skip-duplicate',
				sizeBytes: duplicateOf.size ?? videoFile.size
			};
			worker.fileProcessed(basename(videoFile.path), true);
		} else {
			// Ensure season folder exists
			await ensureDirectory(dirname(destPath));

			// Transfer file using mode based on seeding state
			const preserveSymlinks = rootFolder.preserveSymlinks ?? false;
			transferResult = await transferFileWithMode(videoFile.path, destPath, {
				importMode: importOptions?.effectiveImportMode ?? ImportMode.Auto,
				canMoveFiles,
				preserveSymlinks,
				preferHardlink: importOptions?.preferHardlink ?? true,
				permissions: {
					preservePermissions: importOptions?.preservePermissions ?? false,
					chmodFile: importOptions?.chmodFile ?? ''
				}
			});

			if (!transferResult.success) {
				return {
					success: false,
					sourcePath: videoFile.path,
					error: transferResult.error
				};
			}

			worker.fileTransferred(
				basename(videoFile.path),
				transferResult.mode === 'symlink'
					? 'symlink'
					: transferResult.mode === 'hardlink'
						? 'hardlink'
						: transferResult.mode === 'move'
							? 'move'
							: 'copy'
			);
			warnIfHardlinkFellBackToCopy(
				worker,
				transferResult,
				importOptions?.preferHardlink,
				videoFile.path,
				destPath
			);

			if (importOptions?.deleteEmptyFolders && transferResult.mode === 'move') {
				const downloadPath = queueItem.outputPath ?? queueItem.clientDownloadPath ?? '';
				if (downloadPath) {
					await removeEmptyDirectories(dirname(videoFile.path), downloadPath);
				}
			}

			if (importOptions?.extraFileExtensions?.length) {
				await copyExtraFiles(
					dirname(videoFile.path),
					dirname(destPath),
					importOptions.extraFileExtensions,
					transferResult.mode === 'move',
					{
						preservePermissions: importOptions?.preservePermissions ?? false,
						chmodFile: importOptions?.chmodFile ?? ''
					}
				);
			}
		}

		const importedMetadata = this.buildImportedMetadata(queueItem, videoFile.path, mediaInfo);

		// Check for existing files covering these episodes (upgrade scenario).
		// Coverage rule (acquisition redesign): a multi-episode file is only
		// retired when the incoming acquisition covers every episode it holds
		// - a single-episode upgrade must never orphan the rest of a pack.
		// .strm placeholders hold no exclusive content and always yield.
		const filesToReplace: string[] = computeEpisodeReplacement({
			existingFiles: existingFiles.map((file) => ({
				id: file.id,
				relativePath: file.relativePath,
				quality: file.quality,
				episodeIds: file.episodeIds
			})),
			incomingEpisodeIds: episodeIds,
			retireStrmPlaceholders: true
		}).filter((id) => {
			const file = existingFiles.find((f) => f.id === id);
			// The record for the same destination path is updated in place, not replaced.
			return file?.relativePath !== relativePath;
		});

		if (filesToReplace.length > 0) {
			logger.info(
				{
					seriesId: seriesData.id,
					seasonNumber: seasonNum,
					episodeNumbers: episodeNums,
					filesToReplace
				},
				'Import will replace overlapping episode file(s) per coverage rule'
			);
		}
		// Same reasoning as the movie path (#680): decide on the database as it is
		// now. The snapshot predates the transfer, and the scanner may have
		// registered this path while it ran.
		const existingFileRecord = await db
			.select()
			.from(episodeFiles)
			.where(
				and(eq(episodeFiles.seriesId, seriesData.id), eq(episodeFiles.relativePath, relativePath))
			);

		let fileId: string;
		const fileData = {
			seriesId: seriesData.id,
			seasonNumber: seasonNum,
			episodeIds,
			relativePath,
			size: transferResult.sizeBytes,
			dateAdded: new Date().toISOString(),
			sceneName: importedMetadata.sceneName,
			releaseGroup: importedMetadata.releaseGroup,
			edition: importedMetadata.edition,
			releaseType: episodeNums.length > 1 ? 'multiEpisode' : 'singleEpisode',
			filenameSignature: normalizeFilename(basename(relativePath)),
			quality: importedMetadata.quality,
			mediaInfo,
			infoHash: queueItem.infoHash ?? undefined
		};

		if (existingFileRecord.length > 0) {
			// Update existing record instead of creating duplicate
			fileId = existingFileRecord[0].id;
			await db.update(episodeFiles).set(fileData).where(eq(episodeFiles.id, fileId));
			logger.info(
				{
					fileId,
					relativePath,
					seriesId: seriesData.id
				},
				'Updated existing episode file record'
			);
		} else {
			// Create new file record. On a unique (seriesId, relativePath)
			// conflict - a concurrent import registered the same path after
			// our snapshot - re-select the winning row; continuing with the
			// dangling UUID would attach history/events to a nonexistent row.
			fileId = randomUUID();
			await db
				.insert(episodeFiles)
				.values({
					id: fileId,
					...fileData
				})
				.onConflictDoNothing();

			const inserted = await db
				.select({ id: episodeFiles.id })
				.from(episodeFiles)
				.where(
					and(eq(episodeFiles.seriesId, seriesData.id), eq(episodeFiles.relativePath, relativePath))
				)
				.limit(1);
			if (!inserted[0]) {
				throw new Error(
					`Episode file registration failed: no row for ${relativePath} after insert`
				);
			}
			fileId = inserted[0].id;
		}

		// See the movie import path above for why this exists.
		await db.delete(unmatchedFiles).where(eq(unmatchedFiles.path, destPath));

		// Update episode hasFile flags, and clear the consecutive-failure counter
		// (FailureCapSpecification) now that a search has actually succeeded.
		for (const episodeId of episodeIds) {
			await db
				.update(episodes)
				.set({ hasFile: true, consecutiveFailureCount: 0 })
				.where(eq(episodes.id, episodeId));
		}

		// Audio-language verification (phase D): episode files carry the
		// evidence; the flag lives on the owning series.
		await recalculateShortfallForEpisode(episodeIds[0]);

		// Emit event for SSE clients and buffer for replay
		const episodeEvent = {
			mediaType: 'episode' as const,
			seriesId: seriesData.id,
			episodeIds,
			seasonNumber: seasonNum,
			importedPath: destPath,
			file: {
				id: fileId,
				relativePath,
				size: transferResult.sizeBytes,
				dateAdded: fileData.dateAdded,
				sceneName: fileData.sceneName,
				releaseGroup: fileData.releaseGroup,
				edition: fileData.edition,
				releaseType: fileData.releaseType,
				quality: fileData.quality,
				mediaInfo,
				languages: undefined as string[] | undefined
			},
			wasUpgrade: filesToReplace.length > 0,
			replacedFileIds: filesToReplace.length > 0 ? filesToReplace : undefined,
			timestamp: Date.now()
		};
		this.emit('file:imported', episodeEvent);
		eventBuffer.add(episodeEvent);
		libraryMediaEvents.emitSeriesUpdated(seriesData.id);

		// See the movie import path above for why this exists.
		getMediaBrowserNotifier().queueUpdate(
			destPath,
			filesToReplace.length > 0 ? 'Modified' : 'Created',
			'import'
		);

		// See the movie import path above for why this exists.
		notifySeriesDownload(
			{
				id: seriesData.id,
				title: seriesData.title,
				tvdbId: seriesData.tvdbId,
				path: seriesFolder
			},
			matchingEpisodes.map((ep) => ({
				id: ep.id,
				episodeNumber: ep.episodeNumber,
				seasonNumber: ep.seasonNumber,
				title: ep.title,
				overview: ep.overview,
				airDate: ep.airDate
			})),
			{
				fileId,
				sourcePath: videoFile.path,
				relativePath,
				path: destPath,
				quality:
					[fileData.quality?.resolution, fileData.quality?.source].filter(Boolean).join(' ') ||
					'Unknown',
				size: transferResult.sizeBytes ?? 0
			},
			filesToReplace.length > 0,
			queueItem.downloadId
		).catch((err) => {
			logger.warn(
				{ seriesId: seriesData.id, err: err instanceof Error ? err.message : String(err) },
				'Failed to notify arr-compat webhooks'
			);
		});

		notifications.push({
			mediaType: 'series',
			mediaId: seriesData.id,
			episodeIds,
			releaseName: fileData.sceneName ?? relativePath,
			quality: fileData.quality,
			wasUpgrade: filesToReplace.length > 0
		});

		// Optional sidecar files - see NfoGenerator.ts / SidecarImageService.ts
		// / the movie import path above. TV has three independent levels
		// (episode .nfo, show-level tvshow.nfo + artwork, season poster) since
		// a single episode import shouldn't force rewriting all three every
		// time - most of a show's metadata only needs writing once.
		const sidecarSettings = getSidecarSettings();
		if (sidecarSettings.enabled) {
			if (sidecarSettings.tvEpisodeLevel) {
				try {
					const nfoPath = nfoPathFor(destPath);
					if (await shouldWriteSidecar(nfoPath, sidecarSettings.overwriteExisting)) {
						await writeFile(
							nfoPath,
							buildEpisodeNfo(seriesData, matchingEpisodes, fileData),
							'utf-8'
						);
					}
				} catch (err) {
					logger.warn(
						{ seriesId: seriesData.id, err: err instanceof Error ? err.message : String(err) },
						'Failed to write episode NFO sidecar'
					);
				}
			}

			if (sidecarSettings.tvSeriesLevel) {
				try {
					const tvshowNfoPath = join(seriesFolder, 'tvshow.nfo');
					if (await shouldWriteSidecar(tvshowNfoPath, sidecarSettings.overwriteExisting)) {
						await writeFile(
							tvshowNfoPath,
							buildSeriesNfo(seriesData, sidecarSettings.includeArtwork),
							'utf-8'
						);
					}

					if (sidecarSettings.includeArtwork) {
						const { poster, fanart } = seriesArtworkPaths(seriesFolder);
						await Promise.all([
							downloadSidecarImage(
								tmdbImageUrl(seriesData.posterPath),
								poster,
								sidecarSettings.overwriteExisting
							),
							downloadSidecarImage(
								tmdbImageUrl(seriesData.backdropPath),
								fanart,
								sidecarSettings.overwriteExisting
							)
						]);
					}
				} catch (err) {
					logger.warn(
						{ seriesId: seriesData.id, err: err instanceof Error ? err.message : String(err) },
						'Failed to write series-level sidecar files'
					);
				}
			}

			if (sidecarSettings.tvSeasonLevel) {
				try {
					const [seasonRow] = await db
						.select()
						.from(seasons)
						.where(and(eq(seasons.seriesId, seriesData.id), eq(seasons.seasonNumber, seasonNum)))
						.limit(1);

					if (seasonRow) {
						const seasonNfoPath = join(folderOf(destPath), 'season.nfo');
						if (await shouldWriteSidecar(seasonNfoPath, sidecarSettings.overwriteExisting)) {
							await writeFile(seasonNfoPath, buildSeasonNfo(seasonRow), 'utf-8');
						}

						if (sidecarSettings.includeArtwork && seasonRow.posterPath) {
							await downloadSidecarImage(
								tmdbImageUrl(seasonRow.posterPath),
								seasonArtworkPath(seriesFolder, seasonNum),
								sidecarSettings.overwriteExisting
							);
						}
					}
				} catch (err) {
					logger.warn(
						{
							seriesId: seriesData.id,
							seasonNumber: seasonNum,
							err: err instanceof Error ? err.message : String(err)
						},
						'Failed to write season-level sidecar files'
					);
				}
			}
		}

		// Delete old files if this was an upgrade. Deferred for multi-file
		// acquisitions (per-acquisition retirement after the whole import).
		if (!deferRetirement && filesToReplace.length > 0) {
			// Journal the pending retirement BEFORE deleting: a crash here leaves
			// a 'registered' operation that startup recovery completes. Mirrors
			// the movie path - episode imports are recoverable too.
			const journalId = randomUUID();
			await db.insert(importOperations).values({
				id: journalId,
				queueId: queueItem.id,
				mediaType: 'episode',
				seriesId: seriesData.id,
				episodeIds,
				protocol: queueItem.protocol,
				destinationPath: destPath,
				newFileId: fileId,
				pendingOldFileIds: filesToReplace,
				status: 'registered'
			});

			const failedDeleteIds: string[] = [];
			for (const oldFileId of filesToReplace) {
				const deleteResult = await this.deleteEpisodeFile(
					oldFileId,
					seriesData.id,
					importOptions?.recycleEnabled
				);
				if (deleteResult.success) {
					logger.info(
						{
							seriesId: seriesData.id,
							replacedFileId: oldFileId
						},
						'Successfully deleted old episode file during upgrade'
					);
				} else {
					logger.warn(
						{
							seriesId: seriesData.id,
							replacedFileId: oldFileId,
							error: deleteResult.error
						},
						'Failed to delete old episode file during upgrade'
					);
					failedDeleteIds.push(oldFileId);
				}
			}

			await db
				.update(importOperations)
				.set({
					status: failedDeleteIds.length > 0 ? 'recovery_required' : 'completed',
					failedOldFileIds: failedDeleteIds.length > 0 ? failedDeleteIds : null,
					completedAt: new Date().toISOString(),
					updatedAt: new Date().toISOString()
				})
				.where(eq(importOperations.id, journalId));
		}

		// Update series stats
		await this.updateSeriesStats(seriesData.id);

		return {
			success: true,
			sourcePath: videoFile.path,
			destPath,
			fileId,
			episodeIds,
			wasUpgrade: filesToReplace.length > 0,
			replacedFileId: filesToReplace.length > 0 ? filesToReplace[0] : undefined,
			sceneName: fileData.sceneName,
			releaseGroup: fileData.releaseGroup,
			quality: fileData.quality,
			transferMode: transferResult.mode,
			audioLoss: audioLoss ?? undefined
		};
	}

	/**
	 * Per-acquisition retirement pass for multi-file episode imports.
	 *
	 * Retires existing episode files whose ENTIRE episode coverage is preserved
	 * by the union of episodes the just-imported files deliver (the shared
	 * `computeEpisodeReplacement` coverage rule, state-based and recomputed
	 * against files reloaded at this moment). Files that failed to import are
	 * not part of that union: the old files of their episodes are kept.
	 */
	private async retireFullyCoveredEpisodeFiles(
		seriesData: typeof series.$inferSelect,
		incomingEpisodeIds: string[],
		keepFileIds: Set<string>,
		recycleEnabled: boolean | undefined,
		destinationPath: string
	): Promise<void> {
		const currentFiles = await db
			.select()
			.from(episodeFiles)
			.where(eq(episodeFiles.seriesId, seriesData.id));

		const toRetire = computeEpisodeReplacement({
			existingFiles: currentFiles.map((file) => ({
				id: file.id,
				relativePath: file.relativePath,
				quality: file.quality,
				episodeIds: file.episodeIds
			})),
			incomingEpisodeIds,
			keepFileIds: [...keepFileIds],
			retireStrmPlaceholders: true
		});

		if (toRetire.length === 0) return;

		logger.info(
			{
				seriesId: seriesData.id,
				incomingEpisodes: incomingEpisodeIds.length,
				retireCount: toRetire.length
			},
			'Per-acquisition retirement: removing fully covered old episode files'
		);

		// Journal before any deletion so a crash mid-pass is recoverable.
		const journalId = randomUUID();
		await db.insert(importOperations).values({
			id: journalId,
			mediaType: 'episode',
			seriesId: seriesData.id,
			episodeIds: incomingEpisodeIds,
			destinationPath,
			pendingOldFileIds: toRetire,
			status: 'registered'
		});

		const failedDeleteIds: string[] = [];
		for (const oldFileId of toRetire) {
			const deleteResult = await this.deleteEpisodeFile(
				oldFileId,
				seriesData.id,
				recycleEnabled ?? false
			);
			if (deleteResult.success) {
				logger.info(
					{ seriesId: seriesData.id, replacedFileId: oldFileId },
					'Retired old episode file after full-acquisition import'
				);
			} else {
				logger.warn(
					{
						seriesId: seriesData.id,
						replacedFileId: oldFileId,
						error: deleteResult.error
					},
					'Failed to retire old episode file after full-acquisition import'
				);
				failedDeleteIds.push(oldFileId);
			}
		}

		await db
			.update(importOperations)
			.set({
				status: failedDeleteIds.length > 0 ? 'recovery_required' : 'completed',
				failedOldFileIds: failedDeleteIds.length > 0 ? failedDeleteIds : null,
				completedAt: new Date().toISOString(),
				updatedAt: new Date().toISOString()
			})
			.where(eq(importOperations.id, journalId));

		await this.updateSeriesStats(seriesData.id);
	}

	/**
	 * Find importable video files in a directory
	 */
	private async findImportableFiles(
		downloadPath: string,
		options: ImportableFileOptions
	): Promise<Array<{ path: string; size: number }>> {
		const files: Array<{ path: string; size: number }> = [];

		try {
			const stats = await stat(downloadPath);

			if (stats.isFile()) {
				// Single file download
				if (this.isImportableFile(downloadPath, basename(downloadPath), stats.size, options)) {
					files.push({ path: downloadPath, size: stats.size });
				}
			} else if (stats.isDirectory()) {
				// Directory - find all video files. The walker already confirmed
				// extensionless entries are video by their magic bytes.
				const videoFiles = await findVideoFiles(downloadPath);
				const walkedOptions = { ...options, extensionlessIsVideo: true };
				const disc = findDisc((await listDiscFiles(downloadPath)).files, options.isSeries === true);
				const context = {
					releaseTitle: options.releaseTitle ?? '',
					isSeries: options.isSeries === true
				};

				for (const filePath of videoFiles) {
					try {
						const fileStats = await stat(filePath);
						const relativePath = relative(downloadPath, filePath);
						const { size } = fileStats;
						if (disc?.files.has(relativePath)) {
							logger.info(
								{ filePath, size, reason: 'disc-part' },
								'[ImportService] Skipping file in download'
							);
						} else if (this.isImportableFile(filePath, relativePath, size, walkedOptions)) {
							if (!disc || isMainVideoBesideDisc({ relativePath, size }, disc, context)) {
								files.push({ path: filePath, size });
							} else {
								logger.info(
									{ filePath, size, reason: 'clip-beside-disc' },
									'[ImportService] Skipping file in download'
								);
							}
						}
					} catch (error) {
						logger.warn(
							{
								filePath,
								error: error instanceof Error ? error.message : String(error)
							},
							'[ImportService] Skipping file that could not be read'
						);
					}
				}
			}
		} catch (error) {
			logger.error(
				{
					downloadPath,
					error: error instanceof Error ? error.message : String(error)
				},
				'Failed to scan download path'
			);
		}

		if (options.preferNonStrm) {
			const hasNonStrm = files.some((file) => extname(file.path).toLowerCase() !== '.strm');
			if (hasNonStrm) {
				return files.filter((file) => extname(file.path).toLowerCase() !== '.strm');
			}
		}

		return files;
	}

	/**
	 * Why a folder must not be deleted after an import: it has a disc that was
	 * left out, or a part that cannot be read and may hold one.
	 */
	private async describeLeftDisc(folder: string, isSeries: boolean): Promise<string | undefined> {
		if (!(await stat(folder).catch(() => null))?.isDirectory()) return undefined;
		const { files, unreadable } = await listDiscFiles(folder);
		if (findDisc(files, isSeries)) return 'a DVD or disc image next to it was not imported';
		return unreadable ? 'a part of the download could not be read' : undefined;
	}

	private getImportOptions(
		client?: typeof downloadClients.$inferSelect,
		queueItem?: Pick<
			typeof downloadQueue.$inferSelect,
			'outputPath' | 'clientDownloadPath' | 'seriesId' | 'title'
		>
	): ImportableFileOptions {
		const isMountModeClient =
			client?.implementation === 'sabnzbd' &&
			(client?.mountMode === 'nzbdav' || client?.mountMode === 'altmount');
		const hasDirectStrmPath = [queueItem?.outputPath, queueItem?.clientDownloadPath].some(
			(path) => path?.toLowerCase().endsWith('.strm') ?? false
		);
		return {
			allowStrmSmall: isMountModeClient || hasDirectStrmPath,
			preferNonStrm: isMountModeClient,
			isSeries: Boolean(queueItem?.seriesId),
			releaseTitle: queueItem?.title
		};
	}

	private async resolveImportFile(
		file: { path: string; size: number },
		downloadPath: string,
		options: ImportableFileOptions
	): Promise<{ path: string; size: number } | null> {
		if (await fileExists(file.path)) {
			return file;
		}

		if (!options.allowStrmSmall) {
			return null;
		}

		const ext = extname(file.path).toLowerCase();
		if (ext !== '.strm') {
			return null;
		}

		const refreshed = await this.findImportableFiles(downloadPath, options);
		const candidate =
			refreshed.find((item) => extname(item.path).toLowerCase() === '.strm') ?? refreshed[0];

		if (!candidate) {
			return null;
		}

		logger.debug(
			{
				originalPath: file.path,
				candidatePath: candidate.path,
				downloadPath
			},
			'[ImportService] Retrying missing .strm file with refreshed scan'
		);

		return (await fileExists(candidate.path)) ? candidate : null;
	}

	/**
	 * Check if a file should be imported
	 */
	private isImportableFile(
		filePath: string,
		relativePath: string,
		size: number,
		options: ImportableFileOptions & { extensionlessIsVideo?: boolean }
	): boolean {
		const verdict = classifyImportCandidate(relativePath, size, options);
		if (!verdict.importable) {
			// Logged so a file that is on disk but never imported can be explained
			logger.info(
				{ filePath, size, reason: verdict.reason },
				'[ImportService] Skipping file in download'
			);
		}
		return verdict.importable;
	}

	private async checkBlockedVideoExtensions(
		videoFiles: Array<{ path: string; size: number }>,
		rootFolderBlockedExts: string | null,
		queueItem: typeof downloadQueue.$inferSelect
	): Promise<string | null> {
		let blockedExtensions: string[] = [];

		if (rootFolderBlockedExts) {
			try {
				const parsed = JSON.parse(rootFolderBlockedExts) as string[];
				if (parsed.length > 0) blockedExtensions = parsed;
			} catch {
				// fall through to global
			}
		}

		if (blockedExtensions.length === 0) {
			const { getBlockedVideoExtensions } =
				await import('#lib/server/settings/blocked-extensions.js');
			const global = await getBlockedVideoExtensions();
			blockedExtensions = global.extensions;
		}

		if (blockedExtensions.length === 0) return null;

		const matchedFiles = videoFiles.filter((f) => {
			const dotIndex = f.path.lastIndexOf('.');
			if (dotIndex === -1) return false;
			const ext = f.path.slice(dotIndex).toLowerCase();
			return blockedExtensions.includes(ext);
		});

		if (matchedFiles.length === 0) return null;

		const fileList = matchedFiles.map((f) => basename(f.path)).join(', ');
		const errorMessage = `Blocked video extension detected: ${fileList}`;

		logger.warn(
			{
				title: queueItem.title,
				matchedFiles: matchedFiles.map((f) => f.path),
				blockedExtensions
			},
			'Rejecting import due to blocked video extensions'
		);

		try {
			const { blocklistService } =
				await import('#lib/server/monitoring/specifications/BlocklistSpecification.js');
			await blocklistService.addToBlocklist(
				{
					title: queueItem.title,
					infoHash: queueItem.infoHash ?? undefined,
					indexerId: queueItem.indexerId ?? undefined,
					quality: queueItem.quality ?? undefined,
					size: queueItem.size ?? undefined,
					protocol: queueItem.protocol
				},
				{
					movieId: queueItem.movieId ?? undefined,
					seriesId: queueItem.seriesId ?? undefined,
					episodeIds: queueItem.episodeIds ?? undefined,
					reason: 'blocked_extension',
					message: errorMessage
				}
			);
		} catch (blocklistError) {
			logger.warn(
				{
					title: queueItem.title,
					error: blocklistError instanceof Error ? blocklistError.message : String(blocklistError)
				},
				'Failed to add blocked extension release to blocklist'
			);
		}

		return errorMessage;
	}

	/**
	 * Scan a directory for dangerous or executable files
	 * Following Radarr's DownloadedMovieImportService pattern
	 * @see https://github.com/Radarr/Radarr/blob/develop/src/NzbDrone.Core/MediaFiles/DownloadedMovieImportService.cs
	 */
	private async scanForDangerousFiles(downloadPath: string): Promise<DangerousFileResult> {
		const result: DangerousFileResult = {
			hasDangerousFiles: false,
			dangerousFiles: []
		};

		try {
			const stats = await stat(downloadPath);

			if (stats.isFile()) {
				// Single file - check it directly
				const ext = extname(downloadPath).toLowerCase();
				if ((DANGEROUS_EXTENSIONS as readonly string[]).includes(ext)) {
					result.hasDangerousFiles = true;
					result.dangerousFiles.push({ path: downloadPath, extension: ext, reason: 'dangerous' });
				} else if ((EXECUTABLE_EXTENSIONS as readonly string[]).includes(ext)) {
					result.hasDangerousFiles = true;
					result.dangerousFiles.push({ path: downloadPath, extension: ext, reason: 'executable' });
				}
			} else if (stats.isDirectory()) {
				// Recursively scan directory for dangerous files
				await this.scanDirectoryForDangerousFiles(downloadPath, result);
			}
		} catch (error) {
			logger.warn(
				{
					downloadPath,
					error: error instanceof Error ? error.message : String(error)
				},
				'Failed to scan for dangerous files'
			);
		}

		return result;
	}

	/**
	 * Recursively scan a directory for dangerous files
	 */
	private async scanDirectoryForDangerousFiles(
		dir: string,
		result: DangerousFileResult
	): Promise<void> {
		try {
			const { readdir } = await import('fs/promises');
			const entries = await readdir(dir, { withFileTypes: true });

			for (const entry of entries) {
				const fullPath = join(dir, entry.name);

				if (entry.isDirectory()) {
					// Skip hidden directories
					if (entry.name.startsWith('.') || entry.name.startsWith('@')) {
						continue;
					}
					await this.scanDirectoryForDangerousFiles(fullPath, result);
				} else if (entry.isFile()) {
					const ext = extname(entry.name).toLowerCase();
					if ((DANGEROUS_EXTENSIONS as readonly string[]).includes(ext)) {
						result.hasDangerousFiles = true;
						result.dangerousFiles.push({ path: fullPath, extension: ext, reason: 'dangerous' });
					} else if ((EXECUTABLE_EXTENSIONS as readonly string[]).includes(ext)) {
						result.hasDangerousFiles = true;
						result.dangerousFiles.push({ path: fullPath, extension: ext, reason: 'executable' });
					}
				}
			}
		} catch (error) {
			logger.warn(
				{
					dir,
					error: error instanceof Error ? error.message : String(error)
				},
				'Failed to scan directory for dangerous files'
			);
		}
	}

	/**
	 * Get a NamingService instance with current database config
	 */
	private getNamingService(): NamingService {
		const config = namingSettingsService.getConfigSync();
		return new NamingService(config);
	}

	private buildSeasonFolderName(seasonNumber: number, series?: Partial<MediaNamingInfo>): string {
		return this.getNamingService().generateSeasonFolderName(seasonNumber, series);
	}

	private buildEpisodeRelativePath(
		useSeasonFolders: boolean,
		seasonNumber: number,
		destFileName: string,
		series?: Partial<MediaNamingInfo>
	): string {
		return useSeasonFolders
			? join(this.buildSeasonFolderName(seasonNumber, series), destFileName)
			: destFileName;
	}

	private formatAudioChannels(channels?: number): string | undefined {
		if (!channels) return undefined;
		const map: Record<number, string> = { 1: '1.0', 2: '2.0', 6: '5.1', 8: '7.1' };
		return map[channels] ?? `${channels}.0`;
	}

	/**
	 * A file ffprobe cannot read is not importable. Without this check a
	 * corrupt fragment or a still-downloading file adopted by mistake would
	 * be renamed into the library as a successful import (#532). STRM
	 * placeholders never produce null - extractMediaInfo returns synthetic
	 * info for those.
	 */
	private getMediaProbeFailure(
		sourcePath: string,
		mediaInfo: Awaited<ReturnType<typeof mediaInfoService.extractMediaInfo>>
	): ImportResult | null {
		if (mediaInfo) return null;
		return {
			success: false,
			sourcePath,
			error: 'Media validation failed: ffprobe could not read the file'
		};
	}

	private async buildMovieFileName(
		movie: typeof movies.$inferSelect,
		sourcePath: string,
		queueItem: typeof downloadQueue.$inferSelect,
		mediaInfo?: Awaited<ReturnType<typeof mediaInfoService.extractMediaInfo>>
	): Promise<string> {
		const parsed = this.parser.parse(queueItem.title);
		const fromRelease = releaseToNamingInfo(parsed, sourcePath);
		// Parity with rename preview: a {Title:xx} token must localize the same
		// way at import time, or every imported file would immediately be
		// flagged as a pending rename.
		const localizedTitles = await resolveLocalizedTitlesForFormats('movie', movie.tmdbId);

		const namingInfo: MediaNamingInfo = {
			title: movie.title,
			originalTitle: movie.originalTitle ?? undefined,
			year: movie.year ?? undefined,
			tmdbId: movie.tmdbId,
			imdbId: movie.imdbId ?? undefined,
			collectionName: movie.collectionName ?? undefined,
			localizedTitles,
			...fromRelease,
			bitDepth: mediaInfo?.videoBitDepth?.toString() ?? fromRelease.bitDepth,
			audioCodec: mediaInfo?.audioCodec ?? fromRelease.audioCodec,
			audioChannels:
				this.formatAudioChannels(mediaInfo?.audioChannels) ?? fromRelease.audioChannels,
			audioLanguages: resolveAudioLanguages(mediaInfo?.audioLanguages)
		};

		return this.getNamingService().generateMovieFileName(namingInfo);
	}

	private async buildEpisodeFileName(
		seriesData: typeof series.$inferSelect,
		seasonNum: number,
		episodeNums: number[],
		sourcePath: string,
		queueItem: typeof downloadQueue.$inferSelect,
		episodeTitle?: string,
		absoluteNumber?: number,
		airDate?: string,
		mediaInfo?: Awaited<ReturnType<typeof mediaInfoService.extractMediaInfo>>,
		seasonYear?: number
	): Promise<string> {
		const parsed = this.parser.parse(queueItem.title);
		const isAnime = seriesData.seriesType === 'anime';
		const isDaily = seriesData.seriesType === 'daily';
		const fromRelease = releaseToNamingInfo(parsed, sourcePath);
		const localizedTitles = await resolveLocalizedTitlesForFormats(
			'series',
			seriesData.tmdbId ?? undefined
		);

		// IMPORTANT: Spread releaseToNamingInfo FIRST, then override with explicit values.
		// This prevents season pack parsing from overwriting per-file episode numbers.
		const namingInfo: MediaNamingInfo = {
			...fromRelease,
			title: seriesData.title,
			originalTitle: seriesData.originalTitle ?? undefined,
			year: seriesData.year ?? undefined,
			tmdbId: seriesData.tmdbId ?? undefined,
			tvdbId: seriesData.tvdbId ?? undefined,
			imdbId: seriesData.imdbId ?? undefined,
			localizedTitles,
			seasonNumber: seasonNum,
			seasonYear,
			episodeNumbers: episodeNums,
			episodeTitle,
			absoluteNumber,
			airDate,
			isAnime,
			isDaily,
			bitDepth: mediaInfo?.videoBitDepth?.toString() ?? fromRelease.bitDepth,
			audioCodec: mediaInfo?.audioCodec ?? fromRelease.audioCodec,
			audioChannels:
				this.formatAudioChannels(mediaInfo?.audioChannels) ?? fromRelease.audioChannels,
			audioLanguages: resolveAudioLanguages(mediaInfo?.audioLanguages)
		};

		return this.getNamingService().generateEpisodeFileName(namingInfo);
	}

	private getFallbackAbsoluteEpisodeNumber(
		allEpisodes: Array<typeof episodes.$inferSelect>,
		episodeId?: string
	): number | undefined {
		if (!episodeId) {
			return undefined;
		}

		let lastAbsolute = 0;
		const regularEpisodes = [...allEpisodes]
			.filter((episode) => episode.seasonNumber > 0)
			.sort((a, b) => {
				if (a.seasonNumber !== b.seasonNumber) {
					return a.seasonNumber - b.seasonNumber;
				}
				return a.episodeNumber - b.episodeNumber;
			});

		for (const episode of regularEpisodes) {
			const absoluteNumber =
				typeof episode.absoluteEpisodeNumber === 'number' && episode.absoluteEpisodeNumber > 0
					? episode.absoluteEpisodeNumber
					: lastAbsolute + 1;

			lastAbsolute = absoluteNumber;
			if (episode.id === episodeId) {
				return absoluteNumber;
			}
		}

		return undefined;
	}

	private normalizeUnknownValue(value?: string | null): string | undefined {
		if (!value) return undefined;
		const trimmed = value.trim();
		if (!trimmed) return undefined;

		const normalized = trimmed.toLowerCase();
		if (normalized === 'unknown' || normalized === 'n/a' || normalized === '-') {
			return undefined;
		}

		return trimmed;
	}

	private firstKnownValue(...values: Array<string | null | undefined>): string | undefined {
		for (const value of values) {
			const normalized = this.normalizeUnknownValue(value);
			if (normalized) return normalized;
		}
		return undefined;
	}

	private hasKnownQualityMetadata(parsed: ReturnType<ReleaseParser['parse']>): boolean {
		return (
			parsed.resolution !== 'unknown' ||
			parsed.source !== 'unknown' ||
			parsed.codec !== 'unknown' ||
			parsed.hdr !== null ||
			Boolean(parsed.releaseGroup)
		);
	}

	private resolveSourceReleaseContext(sourcePath: string): {
		sourceName: string;
		parsed: ReturnType<ReleaseParser['parse']>;
	} {
		const fileSourceName = getMediaParseStem(sourcePath);
		const parentFolderName = getMediaParseStem(basename(dirname(sourcePath)));
		const candidates = [fileSourceName, parentFolderName].filter(
			(candidate, index, all) =>
				candidate && all.findIndex((value) => value === candidate) === index
		);

		const [primaryCandidate] = candidates;
		if (!primaryCandidate) {
			return {
				sourceName: basename(sourcePath, extname(sourcePath)),
				parsed: this.parser.parse(basename(sourcePath, extname(sourcePath)))
			};
		}

		const primaryParsed = this.parser.parse(primaryCandidate);
		if (this.hasKnownQualityMetadata(primaryParsed) || candidates.length === 1) {
			return {
				sourceName: primaryCandidate,
				parsed: primaryParsed
			};
		}

		for (let i = 1; i < candidates.length; i++) {
			const fallbackCandidate = candidates[i];
			if (!fallbackCandidate) continue;
			const fallbackParsed = this.parser.parse(fallbackCandidate);
			if (!this.hasKnownQualityMetadata(fallbackParsed)) {
				continue;
			}

			logger.info(
				{
					sourcePath,
					fallbackToken: fallbackCandidate
				},
				'[ImportService] Using fallback source context for metadata parsing'
			);

			return {
				sourceName: fallbackCandidate,
				parsed: fallbackParsed
			};
		}

		return {
			sourceName: primaryCandidate,
			parsed: primaryParsed
		};
	}

	private mapMediaInfoResolution(
		mediaInfo?: { width?: number; height?: number } | null
	): string | undefined {
		if (!mediaInfo) return undefined;

		const label = MediaInfoService.getResolutionLabel(
			mediaInfo.width,
			mediaInfo.height
		).toLowerCase();
		if (label === 'unknown') return undefined;
		if (label === '4k') return '2160p';
		return /^\d{3,4}p$/.test(label) ? label : undefined;
	}

	private mapMediaInfoCodec(codec?: string): string | undefined {
		const normalized = this.normalizeUnknownValue(codec)?.toLowerCase();
		if (!normalized) return undefined;
		const compact = normalized.replace(/[^a-z0-9+]/g, '');

		if (compact.includes('av1')) return 'av1';
		if (compact.includes('hevc') || compact.includes('h265') || compact.includes('x265'))
			return 'h265';
		if (compact.includes('avc') || compact.includes('h264') || compact.includes('x264'))
			return 'h264';
		if (compact.includes('vc1')) return 'vc1';
		if (compact.includes('mpeg2') || compact.includes('m2v')) return 'mpeg2';
		if (compact.includes('xvid')) return 'xvid';
		if (compact.includes('divx')) return 'divx';

		return undefined;
	}

	/**
	 * Headline HDR format from a MediaInfo label.
	 *
	 * The label parser returns the full set; persisted `hdr` keeps the best
	 * entry so existing scalar consumers keep working.
	 */
	private mapMediaInfoHdr(hdr?: string): string | undefined {
		return hdrFormatsFromLabel(this.normalizeUnknownValue(hdr))[0];
	}

	/**
	 * Merge every available HDR source into the canonical format set.
	 *
	 * Stored queue metadata wins when present (it was resolved at grab time);
	 * otherwise parsed titles and the MediaInfo label are combined, because a
	 * single source can miss a format the others saw.
	 */
	private resolveHdrFormats(sources: {
		stored?: string[] | null;
		parsed?: HdrFormat[][];
		mediaInfoLabel?: string;
	}): HdrFormat[] | undefined {
		const stored = (sources.stored ?? []).filter(isHdrFormat);
		if (stored.length > 0) {
			return sortHdrFormats(stored);
		}

		const combined = (sources.parsed ?? []).flat();
		const resolved = sortHdrFormats([...combined, ...hdrFormatsFromLabel(sources.mediaInfoLabel)]);
		return resolved.length > 0 ? resolved : undefined;
	}

	private buildImportedMetadata(
		queueItem: Pick<typeof downloadQueue.$inferSelect, 'title' | 'quality' | 'releaseGroup'>,
		sourcePath: string,
		mediaInfo: {
			width?: number;
			height?: number;
			videoCodec?: string;
			videoHdrFormat?: string;
		} | null
	): {
		sceneName: string;
		releaseGroup?: string;
		edition?: string;
		quality: {
			resolution?: string;
			source?: string;
			codec?: string;
			hdr?: string;
			/** Every detected HDR format, best-first (#640). */
			hdrFormats?: string[];
		};
	} {
		const queueParsed = this.parser.parse(queueItem.title);
		const { sourceName, parsed: sourceParsed } = this.resolveSourceReleaseContext(sourcePath);
		const queueQuality = queueItem.quality ?? undefined;

		const hasQueueMetadata =
			this.hasKnownQualityMetadata(queueParsed) ||
			Boolean(
				this.firstKnownValue(
					queueItem.releaseGroup,
					queueQuality?.resolution,
					queueQuality?.source,
					queueQuality?.codec,
					queueQuality?.hdr
				)
			);
		const hasSourceMetadata = this.hasKnownQualityMetadata(sourceParsed);
		const sceneName = !hasQueueMetadata && hasSourceMetadata ? sourceName : queueItem.title;

		return {
			sceneName,
			edition: queueParsed.edition ?? sourceParsed.edition ?? undefined,
			releaseGroup: this.firstKnownValue(
				queueItem.releaseGroup,
				queueParsed.releaseGroup,
				sourceParsed.releaseGroup
			),
			quality: {
				resolution: this.firstKnownValue(
					queueQuality?.resolution,
					queueParsed.resolution,
					sourceParsed.resolution,
					this.mapMediaInfoResolution(mediaInfo)
				),
				source: this.firstKnownValue(queueQuality?.source, queueParsed.source, sourceParsed.source),
				codec: this.firstKnownValue(
					queueQuality?.codec,
					queueParsed.codec,
					sourceParsed.codec,
					this.mapMediaInfoCodec(mediaInfo?.videoCodec)
				),
				hdr: this.firstKnownValue(
					queueQuality?.hdr,
					queueParsed.hdr ?? undefined,
					sourceParsed.hdr ?? undefined,
					this.mapMediaInfoHdr(mediaInfo?.videoHdrFormat)
				),
				hdrFormats: this.resolveHdrFormats({
					stored: queueQuality?.hdrFormats,
					parsed: [queueParsed.hdrFormats, sourceParsed.hdrFormats],
					mediaInfoLabel: mediaInfo?.videoHdrFormat
				})
			}
		};
	}

	/**
	 * Update series and season episode counts.
	 * Public so it can be called after library scans to refresh cached counts.
	 */
	async updateSeriesStats(seriesId: string): Promise<void> {
		await refreshEpisodeCounts(seriesId);
	}

	/**
	 * Delete a movie file (both database record and physical file).
	 *
	 * Public so other edit-time flows (e.g. removing now-redundant quality tiers
	 * on a desiredQualities change) can reuse the gold-standard delete path:
	 * resolves the full path, recycles-or-unlinks, cleans the DB row, and emits
	 * the `file:deleted` SSE event.
	 */
	async deleteMovieFile(
		fileId: string,
		movieId: string,
		recycleEnabled?: boolean
	): Promise<{ success: boolean; error?: string }> {
		try {
			// Get file info before deleting
			const [fileRecord] = await db
				.select()
				.from(movieFiles)
				.where(eq(movieFiles.id, fileId))
				.limit(1);

			if (!fileRecord) {
				return { success: false, error: 'File record not found' };
			}

			// Get movie to build full path
			const [movie] = await db.select().from(movies).where(eq(movies.id, movieId)).limit(1);

			if (!movie || !movie.rootFolderId) {
				return { success: false, error: 'Movie or root folder not found' };
			}

			// Get root folder
			const [rootFolder] = await db
				.select()
				.from(rootFolders)
				.where(eq(rootFolders.id, movie.rootFolderId))
				.limit(1);

			if (!rootFolder) {
				return { success: false, error: 'Root folder not found' };
			}

			// Build full path
			const fullPath = join(rootFolder.path, movie.path, fileRecord.relativePath);

			// Delete or recycle physical file if it exists. On failure the DB
			// row is KEPT: dropping ownership while the file remains lets a
			// later scan rediscover it as a phantom re-import.
			try {
				await deletePhysicalFile(fullPath, !!recycleEnabled, rootFolder.path);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				logger.warn(
					{
						fileId,
						path: fullPath,
						err: error
					},
					'Failed to delete/recycle physical file - keeping DB row for retry'
				);
				return {
					success: false,
					error: `Physical delete failed: ${message} (row kept)`
				};
			}

			// Best-effort: remove the .nfo sidecar too, so retiring this file
			// (e.g. an upgrade bringing in a differently-named replacement)
			// doesn't leave a stale, orphaned .nfo sitting under the old name.
			try {
				await deletePhysicalFile(nfoPathFor(fullPath), !!recycleEnabled, rootFolder.path);
			} catch (error) {
				logger.warn(
					{ fileId, path: nfoPathFor(fullPath), err: error },
					'Failed to delete/recycle .nfo sidecar (non-fatal)'
				);
			}

			await deleteSubtitlesOfRemovedVideo({
				videoPath: fullPath,
				rootFolderPath: rootFolder.path,
				recycleEnabled: !!recycleEnabled,
				owner: { movieId }
			});

			// Delete database record
			await db.delete(movieFiles).where(eq(movieFiles.id, fileId));

			// Emit event for SSE clients
			this.emit('file:deleted', {
				mediaType: 'movie',
				movieId,
				fileId,
				filePath: fullPath
			});

			logger.info({ fileId, movieId }, 'Deleted movie file record');
			return { success: true };
		} catch (error) {
			const errorMessage = error instanceof Error ? error.message : String(error);
			logger.error({ fileId, err: error }, 'Failed to delete movie file');
			return { success: false, error: errorMessage };
		}
	}

	/**
	 * Delete an episode file (both database record and physical file)
	 */
	async deleteEpisodeFile(
		fileId: string,
		seriesId: string,
		recycleEnabled?: boolean
	): Promise<{ success: boolean; error?: string }> {
		try {
			// Get file info before deleting
			const [fileRecord] = await db
				.select()
				.from(episodeFiles)
				.where(eq(episodeFiles.id, fileId))
				.limit(1);

			if (!fileRecord) {
				return { success: false, error: 'File record not found' };
			}

			// Get series to build full path
			const [seriesData] = await db.select().from(series).where(eq(series.id, seriesId)).limit(1);

			if (!seriesData || !seriesData.rootFolderId) {
				return { success: false, error: 'Series or root folder not found' };
			}

			// Get root folder
			const [rootFolder] = await db
				.select()
				.from(rootFolders)
				.where(eq(rootFolders.id, seriesData.rootFolderId))
				.limit(1);

			if (!rootFolder) {
				return { success: false, error: 'Root folder not found' };
			}

			// Build full path
			const fullPath = join(rootFolder.path, seriesData.path, fileRecord.relativePath);

			// Delete or recycle physical file if it exists. On failure the DB
			// row is KEPT: dropping ownership while the file remains lets a
			// later scan rediscover it as a phantom re-import.
			try {
				if (await fileExists(fullPath)) {
					if (recycleEnabled) {
						await moveToRecycleBin(fullPath, rootFolder.path);
						logger.info({ fileId, path: fullPath }, 'Moved old episode file to recycle bin');
					} else {
						await unlink(fullPath);
						logger.info({ fileId, path: fullPath }, 'Deleted old episode file');
					}
				}
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				logger.warn(
					{
						fileId,
						path: fullPath,
						err: error
					},
					'Failed to delete/recycle physical file - keeping DB row for retry'
				);
				return {
					success: false,
					error: `Physical delete failed: ${message} (row kept)`
				};
			}

			// Best-effort: remove the .nfo sidecar too, so retiring this file
			// (e.g. an upgrade bringing in a differently-named replacement)
			// doesn't leave a stale, orphaned .nfo sitting under the old name.
			try {
				const nfoPath = nfoPathFor(fullPath);
				if (await fileExists(nfoPath)) {
					if (recycleEnabled) {
						await moveToRecycleBin(nfoPath, rootFolder.path);
					} else {
						await unlink(nfoPath);
					}
				}
			} catch (error) {
				logger.warn(
					{ fileId, path: nfoPathFor(fullPath), err: error },
					'Failed to delete/recycle .nfo sidecar (non-fatal)'
				);
			}

			await deleteSubtitlesOfRemovedVideo({
				videoPath: fullPath,
				rootFolderPath: rootFolder.path,
				recycleEnabled: !!recycleEnabled,
				owner: { episodeIds: fileRecord.episodeIds ?? [] }
			});

			// Delete database record
			await db.delete(episodeFiles).where(eq(episodeFiles.id, fileId));

			// Update episode hasFile flags
			for (const episodeId of fileRecord.episodeIds ?? []) {
				// Check if episode has other files
				const otherFiles = await db
					.select()
					.from(episodeFiles)
					.where(eq(episodeFiles.seriesId, seriesId));

				const hasOtherFile = otherFiles.some((f) => f.episodeIds?.includes(episodeId) ?? false);

				if (!hasOtherFile) {
					await db.update(episodes).set({ hasFile: false }).where(eq(episodes.id, episodeId));
				}
			}

			// Update series stats
			await this.updateSeriesStats(seriesId);

			// Emit event for SSE clients
			this.emit('file:deleted', {
				mediaType: 'episode',
				seriesId,
				fileId,
				episodeIds: fileRecord.episodeIds ?? [],
				filePath: fullPath
			});

			logger.info({ fileId, seriesId }, 'Deleted episode file record');
			return { success: true };
		} catch (error) {
			const errorMessage = error instanceof Error ? error.message : String(error);
			logger.error({ fileId, err: error }, 'Failed to delete episode file');
			return { success: false, error: errorMessage };
		}
	}

	/**
	 * Trigger subtitle search for newly imported media
	 * Runs asynchronously and doesn't block import completion
	 */
	async triggerSubtitleSearch(mediaType: 'movie' | 'episode', mediaId: string): Promise<void> {
		try {
			// Check if subtitle search on import is enabled
			const settings = await monitoringScheduler.getSettings();
			if (!settings.subtitleSearchOnImportEnabled) {
				logger.debug(
					{
						mediaType,
						mediaId
					},
					'[ImportService] Subtitle search on import is disabled'
				);
				return;
			}

			// Use the standalone import service for subtitle search
			const result = await searchSubtitlesForNewMedia(mediaType, mediaId);

			logger.info(
				{
					mediaType,
					mediaId,
					downloaded: result.downloaded,
					errors: result.errors.length
				},
				'[ImportService] Post-import subtitle search completed'
			);
		} catch (error) {
			// Log but don't fail - subtitle search is supplementary
			logger.warn(
				{
					mediaType,
					mediaId,
					error: error instanceof Error ? error.message : String(error)
				},
				'[ImportService] Post-import subtitle search failed'
			);
		}
	}

	/**
	 * Trigger subtitle search for episodes associated with imported episode files
	 */
	async triggerSubtitleSearchForEpisodeFiles(fileIds: string[]): Promise<void> {
		// Check if subtitle search on import is enabled
		const settings = await monitoringScheduler.getSettings();
		if (!settings.subtitleSearchOnImportEnabled) {
			logger.debug('[ImportService] Subtitle search on import is disabled');
			return;
		}

		// Collect unique episode IDs from all files
		const uniqueEpisodeIds = new Set<string>();

		for (const fileId of fileIds) {
			const [file] = await db
				.select()
				.from(episodeFiles)
				.where(eq(episodeFiles.id, fileId))
				.limit(1);

			if (file?.episodeIds) {
				for (const epId of file.episodeIds) {
					uniqueEpisodeIds.add(epId);
				}
			}
		}

		if (uniqueEpisodeIds.size === 0) {
			return;
		}

		// Trigger subtitle search for each episode
		let totalDownloaded = 0;
		let totalErrors = 0;

		for (const episodeId of uniqueEpisodeIds) {
			try {
				const result = await searchSubtitlesForNewMedia('episode', episodeId);
				totalDownloaded += result.downloaded;
				totalErrors += result.errors.length;
			} catch (error) {
				totalErrors++;
				logger.warn(
					{
						episodeId,
						error: error instanceof Error ? error.message : String(error)
					},
					'[ImportService] Failed to search subtitles for episode'
				);
			}
		}

		logger.info(
			{
				episodeCount: uniqueEpisodeIds.size,
				downloaded: totalDownloaded,
				errors: totalErrors
			},
			'[ImportService] Post-import episode subtitle search completed'
		);
	}

	/**
	 * Create a history record for a completed import
	 */
	private async createHistoryRecord(
		queueItem: typeof downloadQueue.$inferSelect,
		status: 'imported' | 'failed' | 'rejected' | 'removed',
		extras: {
			statusReason?: string;
			importedPath?: string;
			movieFileId?: string;
			episodeFileIds?: string[];
			title?: string;
			releaseGroup?: string;
			quality?: typeof downloadQueue.$inferSelect.quality;
			transferMode?: TransferMode;
			importedFiles?: ImportResult[];
		} = {}
	): Promise<void> {
		// Get download client name
		const [client] = await db
			.select()
			.from(downloadClients)
			.where(eq(downloadClients.id, queueItem.downloadClientId))
			.limit(1);

		// Calculate download time
		let downloadTimeSeconds: number | undefined;
		if (queueItem.startedAt && queueItem.completedAt) {
			const startTime = new Date(queueItem.startedAt).getTime();
			const endTime = new Date(queueItem.completedAt).getTime();
			downloadTimeSeconds = Math.floor((endTime - startTime) / 1000);
		}

		const historyValues: Partial<typeof downloadHistory.$inferInsert> = {
			downloadClientId: queueItem.downloadClientId,
			downloadClientName: client?.name,
			downloadId: queueItem.downloadId,
			infoHash: queueItem.infoHash,
			title: extras.title ?? queueItem.title,
			indexerId: queueItem.indexerId,
			indexerName: queueItem.indexerName,
			protocol: queueItem.protocol,
			mediaItemId: queueItem.mediaItemId,
			movieId: queueItem.movieId,
			seriesId: queueItem.seriesId,
			episodeIds: queueItem.episodeIds ?? undefined,
			seasonNumber: queueItem.seasonNumber,
			status,
			statusReason: extras.statusReason,
			isUpgrade: queueItem.isUpgrade,
			grabReason: queueItem.grabReason,
			size: queueItem.size,
			downloadTimeSeconds,
			finalRatio: queueItem.ratio,
			quality: (extras.quality ?? queueItem.quality) as typeof downloadHistory.$inferInsert.quality,
			importedPath: extras.importedPath,
			movieFileId: extras.movieFileId,
			episodeFileIds: extras.episodeFileIds,
			transferMode: extras.transferMode,
			importedFiles: extras.importedFiles?.flatMap(
				({ sourcePath, destPath, fileId, episodeIds }) =>
					destPath && fileId ? [{ sourcePath, destPath, fileId, episodeIds }] : []
			),
			grabbedAt: queueItem.addedAt,
			completedAt: queueItem.completedAt,
			releaseGroup: extras.releaseGroup ?? queueItem.releaseGroup,
			importedAt: new Date().toISOString()
		};

		// If this queue attempt was previously recorded as failed, convert that row
		// to imported/recovered instead of creating duplicate activity rows.
		if (status === 'imported' && queueItem.addedAt) {
			const failedCandidates = await db
				.select({
					id: downloadHistory.id,
					downloadId: downloadHistory.downloadId,
					title: downloadHistory.title,
					movieId: downloadHistory.movieId,
					seriesId: downloadHistory.seriesId
				})
				.from(downloadHistory)
				.where(
					and(
						eq(downloadHistory.status, 'failed'),
						eq(downloadHistory.grabbedAt, queueItem.addedAt)
					)
				);

			const failedRecord = failedCandidates.find((candidate) => {
				const sameDownloadId =
					candidate.downloadId &&
					queueItem.downloadId &&
					candidate.downloadId === queueItem.downloadId;
				if (sameDownloadId) return true;

				const sameTitleAndMedia =
					candidate.title === queueItem.title &&
					candidate.movieId === queueItem.movieId &&
					candidate.seriesId === queueItem.seriesId;
				return sameTitleAndMedia;
			});

			if (failedRecord) {
				// The failure reason goes. A reason the import itself reports
				// (such as the undelivered scope, #653) has to survive.
				await db
					.update(downloadHistory)
					.set({
						...historyValues,
						status: 'imported',
						statusReason: extras.statusReason ?? null
					})
					.where(eq(downloadHistory.id, failedRecord.id));
				return;
			}
		}

		await db.insert(downloadHistory).values(historyValues as typeof downloadHistory.$inferInsert);
	}

	/**
	 * Add a note to the history entry of an imported movie file. Appended rather
	 * than passed when the entry is written: the decision to keep the usenet
	 * folder is made afterwards, and the entry may already carry a reason.
	 */
	private async appendHistoryReason(
		queueItem: typeof downloadQueue.$inferSelect,
		movieFileId: string,
		note: string
	): Promise<void> {
		if (!queueItem.addedAt) return;

		const [entry] = await db
			.select({ id: downloadHistory.id, statusReason: downloadHistory.statusReason })
			.from(downloadHistory)
			.where(
				and(
					eq(downloadHistory.movieFileId, movieFileId),
					eq(downloadHistory.grabbedAt, queueItem.addedAt)
				)
			);
		if (!entry) return;

		await db
			.update(downloadHistory)
			.set({ statusReason: [entry.statusReason, note].filter(Boolean).join('; ') })
			.where(eq(downloadHistory.id, entry.id));
	}

	/**
	 * Why the source of an imported usenet download is kept, or undefined when it
	 * may be deleted. The client names the folder, and it can be one that other
	 * downloads or the library use as well. The name of the job shows that a folder
	 * is its own. Not every setup keeps that name, so a folder without it goes too,
	 * unless something is left in it that may belong to another download: a folder
	 * this import took nothing from, or a file that is not a plain by-product.
	 * `content` is what such a folder held when it was checked.
	 */
	private async describeSharedSource(
		queueItem: typeof downloadQueue.$inferSelect,
		sourcePath: string,
		importedFiles: ImportResult[],
		jobName: string | undefined
	): Promise<{ note?: string; content?: FolderContents }> {
		const source = resolve(sourcePath);

		let reason: string | null;
		let content: FolderContents | undefined;
		try {
			const stats = await stat(source).catch((err: NodeJS.ErrnoException) => {
				if (err.code === 'ENOENT') return null;
				throw err;
			});
			// The import moved the one file the client reported.
			if (!stats) return {};

			const isOwn =
				!stats.isDirectory() ||
				[queueItem.title, jobName].some((name) => name && jobFolderOf(source, name));
			content = isOwn ? undefined : await listContents(source);
			// An empty folder can be one that the client is about to fill.
			const left = content && [
				...content.files
					.map(({ file }) => file)
					.filter((file) => !BY_PRODUCTS.has(extname(file).toLowerCase())),
				...content.directories
			];
			const other = left?.find(
				(path) =>
					!importedFiles.some(
						({ sourcePath: taken }) =>
							isSamePath(path, taken) || relativeWithin(path, taken) !== null
					)
			);
			reason =
				(await whyShared(queueItem.id, source, {
					everyCategory: true,
					subfolders: content?.directories,
					title: queueItem.title
				})) ??
				(other
					? `it still holds ${relative(source, other)} and does not have the name of this download`
					: null);
		} catch (err) {
			logger.warn(
				{
					queueId: queueItem.id,
					sourcePath,
					err: err instanceof Error ? err.message : String(err)
				},
				'[ImportService] Failed to check whether other downloads share the usenet source'
			);
			reason = 'it could not be checked for other downloads';
		}
		if (!reason) return { content };

		logger.warn(
			{ queueId: queueItem.id, title: queueItem.title, keptSourcePath: sourcePath, reason },
			'Usenet source may not belong to this download alone - keeping it'
		);
		return { note: `download folder kept: ${sourcePath} (${reason})` };
	}

	/**
	 * Cleanup source folder for usenet downloads.
	 * Usenet downloads don't need to be kept for seeding, so we can delete
	 * the source folder after successful import to save disk space.
	 *
	 * Of a folder that does not have the name of the job, only the checked
	 * `content` goes. A client can start to fill it for another download after the
	 * check, and what it wrote then stays, because its folder is not empty.
	 */
	private async cleanupUsenetSource(sourcePath: string, content?: FolderContents): Promise<void> {
		try {
			// Safety check: Don't delete paths that are too short or look like base directories
			// A valid usenet download path should have the download name as a subfolder
			// A drive letter or share name is no folder level
			const resolvedSource = resolve(sourcePath);
			const pathParts = resolvedSource
				.slice(parse(resolvedSource).root.length)
				.split(sep)
				.filter((p) => p.length > 0);
			if (pathParts.length < 4) {
				logger.warn(
					{
						sourcePath,
						pathDepth: pathParts.length
					},
					'[ImportService] Refusing to delete path that looks like a base directory'
				);
				return;
			}

			// Check if it exists first
			const exists = await fileExists(sourcePath);
			if (!exists) {
				logger.debug({ sourcePath }, '[ImportService] Usenet source already cleaned up');
				return;
			}

			// Check if it's a file or directory
			const stats = await stat(sourcePath);

			if (content) {
				for (const { file } of content.files) await rm(file, { force: true });
				for (const directory of content.directories) await rmdir(directory);
			} else if (stats.isDirectory()) {
				await rm(sourcePath, { recursive: true, force: true });
			} else {
				await unlink(sourcePath);
			}

			logger.info(
				{
					sourcePath,
					wasDirectory: stats.isDirectory()
				},
				'[ImportService] Deleted usenet source after import'
			);
		} catch (err) {
			// Log but don't throw - cleanup failure shouldn't fail the import
			logger.warn(
				{
					sourcePath,
					error: err instanceof Error ? err.message : String(err)
				},
				'[ImportService] Failed to delete usenet source'
			);
		}
	}
}

// Singleton getter - preferred way to access the service
export function getImportService(): ImportService {
	return ImportService.getInstance();
}

// Backward-compatible export (prefer getImportService())
export const importService = ImportService.getInstance();
