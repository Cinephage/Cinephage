import { stat } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';
import { and, eq, isNull, notInArray } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import {
	albums,
	downloadQueue,
	episodes,
	movieFiles,
	movies,
	rootFolders,
	series
} from '#lib/server/db/schema.js';
import { createChildLogger } from '#lib/logging/index.js';
import { AUDIO_EXTENSIONS, DEBRID_STAGING_DIR } from '#lib/server/music/audio-folder.js';
import { sanitizeMusicSegment } from '#lib/server/music/paths.js';
import type { BackgroundService, ServiceStatus } from '#lib/server/services/background-service.js';
import { isImportedQueueStatus } from '#lib/types/queue.js';
import { resolveMovieMultiQuality } from '#lib/server/quality/movie-buckets.js';
import { NamingService } from '#lib/server/library/naming/NamingService.js';
import { namingSettingsService } from '#lib/server/library/naming/NamingSettingsService.js';
import { getDownloadClientManager } from '../DownloadClientManager';
import { DebridImportFinalizer } from './DebridImportFinalizer';
import { mediaInfoService } from '#lib/server/library/media-info.js';
import {
	recalculateMovieShortfall,
	recalculateSeriesShortfall
} from '#lib/server/languages/language-shortfall.js';
import { blocklistService } from '#lib/server/blocklist/BlocklistService.js';
import { albumIdOfMediaItem } from '#lib/server/music/album-of-media-item.js';

/** Best-effort local probe; empty mediaInfo when ffprobe cannot answer. */
async function probeLocalMediaInfo(path: string): Promise<Record<string, unknown>> {
	try {
		return (await mediaInfoService.extractMediaInfo(path)) ?? {};
	} catch {
		return {};
	}
}
import type { DebridImportFinalizerInput } from './DebridImportFinalizer';
import { getDownloadMonitor } from '../monitoring/DownloadMonitorService';
import { DebridFileMaterializer } from './DebridFileMaterializer';
import { ReadyProviderFileMapper } from './ReadyProviderFileMapper';
import type { DebridAdapter, DebridProvider, ProviderItem } from './debrid-adapter';
import { debridErrorMessage, redactDebridDiagnostic } from './diagnostics';

const logger = createChildLogger({ logDomain: 'imports' as const });
const POLL_INTERVAL_MS = 15_000;
const CLAIM_LEASE_MS = 5 * 60_000;
const TERMINAL = ['imported', 'seeding-imported', 'failed', 'removed'] as const;
const NOT_CLAIMABLE = [...TERMINAL, 'postprocessing', 'importing'] as const;
/**
 * A short state name or text with a letter or a digit in it: no link, path or
 * file name with an extension fits.
 */
const STATE_NAME = /^(?=.*[A-Za-z0-9])[\w -]{1,50}\.?$/;

type QueueRow = typeof downloadQueue.$inferSelect;

/** A provider's path as a safe path inside the staging folder. */
function stagedPath(providerPath: string): string {
	return providerPath
		.split(/[\\/]+/)
		.filter((segment) => segment !== '' && segment !== '.' && segment !== '..')
		.map(sanitizeMusicSegment)
		.join('/');
}

/**
 * What to say about a transfer the provider gave up on: its code for the state
 * where it has one, which says enough even if the text does not fit. Debrid-Link
 * has no state names: its providerState is free error text or a placeholder.
 */
function terminalDetail(provider: DebridProvider, item: ProviderItem): string {
	const name =
		provider !== 'debridlink' && STATE_NAME.test(item.providerState)
			? item.providerState
			: undefined;
	if (item.providerCode === undefined) return name ?? item.terminalReason ?? 'unknown';
	const code = String(item.providerCode);
	return name === undefined || name === code ? code : `${code} (${name})`;
}

type ExistingReceipt = {
	finalPath: string;
	sizeBytes: number;
	createdByAttempt: false;
	replacedExisting: false;
};

export class DebridPollService implements BackgroundService {
	readonly name = 'DebridPoll';
	private _status: ServiceStatus = 'pending';
	private _error?: Error;
	private running = false;
	private ticking = false;
	private reconciledFailedHistory = false;
	private timer: ReturnType<typeof setTimeout> | null = null;
	private controller: AbortController | null = null;
	private readonly manager = getDownloadClientManager();
	private readonly mapper = new ReadyProviderFileMapper({
		naming: new NamingService(namingSettingsService.getConfigSync())
	});
	private readonly finalizer = new DebridImportFinalizer();

	get status(): ServiceStatus {
		return this._status;
	}

	get error(): Error | undefined {
		return this._error;
	}

	start(): void {
		if (this.running) return;
		this.running = true;
		this._status = 'ready';
		this.controller = new AbortController();
		this.schedule(0);
	}

	async stop(): Promise<void> {
		this.running = false;
		if (this.timer) clearTimeout(this.timer);
		this.timer = null;
		this.controller?.abort();
		this.controller = null;
		while (this.ticking) await new Promise((resolve) => setTimeout(resolve, 5));
		this._status = 'pending';
	}

	async tickOnce(): Promise<void> {
		if (this.ticking) return;
		this.ticking = true;
		try {
			if (!this.reconciledFailedHistory) {
				await this.reconcileFailedHistory();
				this.reconciledFailedHistory = true;
			}
			const rows = await db
				.select()
				.from(downloadQueue)
				.where(
					and(
						eq(downloadQueue.protocol, 'debrid'),
						notInArray(downloadQueue.status, [...TERMINAL, 'importing'])
					)
				)
				.all();
			for (const row of rows) {
				if (row.status === 'postprocessing' && !this.stale(row.lastAttemptAt)) continue;
				try {
					await this.process(row);
				} catch (error) {
					logger.warn(
						{ queueItemId: row.id, error: debridErrorMessage(error, 'Polling failed') },
						'Debrid queue item remains recoverable after polling failure'
					);
				}
			}
		} finally {
			this.ticking = false;
		}
	}

	private schedule(delay: number): void {
		if (!this.running) return;
		this.timer = setTimeout(() => {
			void this.tickOnce()
				.catch((error) => logger.error({ err: error }, 'Debrid poll failed; it runs again shortly'))
				.finally(() => this.running && this.schedule(POLL_INTERVAL_MS));
		}, delay);
	}

	private async process(row: QueueRow): Promise<void> {
		if (isImportedQueueStatus(row.status) || !(await this.claim(row))) return;
		const [current] = await db
			.select()
			.from(downloadQueue)
			.where(eq(downloadQueue.id, row.id))
			.limit(1);
		if (!current || isImportedQueueStatus(current.status)) return;

		const selected = await this.manager.getDebridClientForAcquisition(
			current.downloadClientId ?? undefined
		);
		if (!selected) {
			await this.retry(
				current.id,
				row.status,
				'Debrid client is unavailable. Re-enable the client and try again.'
			);
			return;
		}

		let providerItem: ProviderItem;
		try {
			providerItem = await selected.adapter.inspect(current.downloadId);
		} catch (error) {
			const message = debridErrorMessage(error, 'Provider inspect failed');
			if (/not found|item not found|no such/i.test(message)) {
				await this.fail(current.id, `Provider item is missing: ${message}`);
			} else {
				await this.retry(current.id, row.status, `Provider inspect failed: ${message}`);
			}
			return;
		}

		switch (providerItem.readiness) {
			case 'terminal': {
				const message = `Provider item is in a terminal state: ${terminalDetail(selected.adapter.provider, providerItem)}`;
				// Trouble at the provider, or a state that names no cause, says nothing about the release
				if (providerItem.releaseFault) await this.failRelease(current, message);
				else await this.fail(current.id, message);
				return;
			}
			case 'awaiting_selection':
				await this.retry(current.id, row.status, 'Provider item awaiting selection');
				return;
			case 'pending':
				await this.retry(current.id, 'downloading', 'Provider item is downloading');
				return;
			case 'ready':
				await this.importReady(
					current,
					providerItem,
					selected.adapter,
					selected.client.removeAfterImport ?? false
				);
		}
	}

	private async claim(row: QueueRow): Promise<boolean> {
		const now = Date.now();
		const previous = row.lastAttemptAt ? Date.parse(row.lastAttemptAt) : 0;
		const claimedAt = new Date(Math.max(now, Number.isFinite(previous) ? previous + 1 : now));
		const previousMatches = row.lastAttemptAt
			? eq(downloadQueue.lastAttemptAt, row.lastAttemptAt)
			: isNull(downloadQueue.lastAttemptAt);
		const result = await db
			.update(downloadQueue)
			.set({ status: 'postprocessing', lastAttemptAt: claimedAt.toISOString() })
			.where(
				and(
					eq(downloadQueue.id, row.id),
					row.status === 'postprocessing'
						? and(eq(downloadQueue.status, 'postprocessing'), previousMatches)
						: notInArray(downloadQueue.status, [...NOT_CLAIMABLE])
				)
			)
			.run();
		return result.changes > 0;
	}

	private stale(lastAttemptAt: string | null): boolean {
		if (!lastAttemptAt) return true;
		const timestamp = Date.parse(lastAttemptAt);
		return !Number.isFinite(timestamp) || Date.now() - timestamp >= CLAIM_LEASE_MS;
	}

	/**
	 * Ordered audio languages for the item's effective language profile
	 * (original first when preferOriginal) - drives the debrid movie
	 * file-choice tiebreaker. Best-effort: empty when unresolvable.
	 */
	private async resolvePreferredAudioLanguages(
		media: { type: 'movie'; movie: { id: string } } | { type: 'series' } | undefined
	): Promise<string[]> {
		if (!media || media.type !== 'movie' || !media.movie.id) return [];
		try {
			const { resolveAudioPreferenceForItem } =
				await import('#lib/server/languages/audio-preference-resolver.js');
			const preference = await resolveAudioPreferenceForItem('movie', media.movie.id);
			const ordered = [
				...(preference.preferOriginal && preference.originalLanguage
					? [preference.originalLanguage]
					: []),
				...preference.languages
			];
			return ordered;
		} catch {
			return [];
		}
	}

	private async importReady(
		row: QueueRow,
		providerItem: ProviderItem,
		adapter: DebridAdapter,
		removeAfterImport: boolean
	): Promise<void> {
		if (row.mediaItemId && !row.movieId && !row.seriesId) {
			await this.importMusic(row, providerItem, adapter, removeAfterImport);
			return;
		}

		const context = await this.mediaContext(row);
		if (!context) {
			await this.fail(row.id, 'Queue item has no resolvable media context');
			return;
		}

		let mapping;
		try {
			mapping = await this.mapper.map({
				providerItem,
				context: {
					queueItem: {
						title: row.title,
						movieId: row.movieId ?? undefined,
						seriesId: row.seriesId ?? undefined,
						episodeIds: row.episodeIds ?? undefined,
						seasonNumber: row.seasonNumber ?? undefined
					},
					media: context.media,
					library: { rootPath: context.rootPath }
				},
				preferredAudioLanguages: await this.resolvePreferredAudioLanguages(context.media)
			});
		} catch (error) {
			await this.fail(
				row.id,
				`Provider file mapping failed: ${debridErrorMessage(error, 'Mapping failed')}`
			);
			return;
		}

		const materializer = new DebridFileMaterializer({
			adapter,
			connectTimeoutMs: 10_000,
			readTimeoutMs: 30_000
		});
		const files: DebridImportFinalizerInput['files'] = [];
		for (const entry of mapping.files) {
			const expectedSize =
				typeof entry.metadata?.sizeBytes === 'number' ? entry.metadata.sizeBytes : 0;
			try {
				const receipt = await this.materialize(
					materializer,
					entry.providerFileRef.providerItemId,
					entry.providerFileRef.providerFileId,
					expectedSize,
					entry.plan,
					context.rootPath
				);
				files.push({
					plan: entry.plan,
					receipt: {
						finalPath: receipt.finalPath,
						sizeBytes: receipt.sizeBytes,
						createdByAttempt: receipt.createdByAttempt,
						replacedExisting: receipt.replacedExisting
					},
					metadata: {
						sourcePath: '',
						sceneName: row.title,
						releaseGroup: row.releaseGroup ?? '',
						seasonNumber: entry.media.seasonNumber ?? row.seasonNumber ?? undefined,
						episodeIds: entry.media.episodeIds ?? row.episodeIds ?? undefined,
						quality: (row.quality ?? undefined) as {
							resolution?: string;
							source?: string;
							codec?: string;
							hdr?: string;
						},
						// The materialized file is on local disk - probe it here
						// instead of persisting empty mediaInfo (phase D fix).
						mediaInfo: await probeLocalMediaInfo(receipt.finalPath)
					}
				});
			} catch (error) {
				const interrupted =
					error instanceof Error &&
					(error.name === 'AbortError' || /abort|cancel/i.test(error.message));
				await this.retry(
					row.id,
					'postprocessing',
					interrupted
						? 'Materialization interrupted by shutdown'
						: `Materialization failed: ${debridErrorMessage(error, 'Transfer failed')}`
				);
				return;
			}
		}

		try {
			const result = await this.finalizer.finalize({
				queueItemId: row.id,
				mediaType: context.mediaType,
				movieId: context.mediaType === 'movie' ? (row.movieId ?? undefined) : undefined,
				seriesId: context.mediaType === 'series' ? (row.seriesId ?? undefined) : undefined,
				files
			});
			if (!result.success) throw new Error('Finalization reported failure');

			// Audio-language verification (phase D): now that probed mediaInfo
			// landed with the files, maintain the shortfall flag.
			if (context.mediaType === 'movie' && row.movieId) {
				await recalculateMovieShortfall(row.movieId);
			} else if (context.mediaType === 'series' && row.seriesId) {
				await recalculateSeriesShortfall(row.seriesId);
			}
		} catch (error) {
			await this.retry(
				row.id,
				'postprocessing',
				`Finalization failed: ${debridErrorMessage(error, 'Finalization failed')}`
			);
			return;
		}

		if (removeAfterImport) await this.removeFromProvider(row, adapter);
	}

	/**
	 * An album has no per-file plan: its audio is fetched into a hidden staging
	 * folder under the album's root, which scans skip, and the music importer
	 * names and places it from there.
	 */
	private async importMusic(
		row: QueueRow,
		providerItem: ProviderItem,
		adapter: DebridAdapter,
		removeAfterImport: boolean
	): Promise<void> {
		const root = db
			.select({ path: rootFolders.path })
			.from(albums)
			.innerJoin(rootFolders, eq(albums.rootFolderId, rootFolders.id))
			.where(eq(albums.mediaItemId, row.mediaItemId!))
			.get();
		if (!root) {
			await this.fail(row.id, 'The album has no root folder to import into');
			return;
		}

		const audio = providerItem.files.filter(
			(file) =>
				file.selected !== false &&
				file.sizeBytes > 0 &&
				AUDIO_EXTENSIONS.has(extname(file.name || file.path).toLowerCase())
		);
		if (audio.length === 0) {
			await this.fail(row.id, 'Provider item has no audio files');
			return;
		}

		const staging = join(root.path, DEBRID_STAGING_DIR, row.id);
		const materializer = new DebridFileMaterializer({
			adapter,
			connectTimeoutMs: 10_000,
			readTimeoutMs: 30_000
		});
		try {
			for (const file of audio) {
				const relativePath = stagedPath(file.path || file.name);
				await this.materialize(
					materializer,
					providerItem.providerItemId,
					file.providerFileId,
					file.sizeBytes,
					{
						fileName: basename(relativePath),
						relativePath,
						finalPath: join(staging, relativePath)
					},
					root.path
				);
			}
		} catch (error) {
			await this.retry(
				row.id,
				'postprocessing',
				`Materialization failed: ${debridErrorMessage(error, 'Transfer failed')}`
			);
			return;
		}

		await db
			.update(downloadQueue)
			.set({ outputPath: staging, errorMessage: null, completedAt: new Date().toISOString() })
			.where(eq(downloadQueue.id, row.id))
			.run();
		try {
			const { musicImportService } = await import('#lib/server/music/MusicImportService.js');
			await musicImportService.importFromQueue(row.id);
		} catch (error) {
			// The music importer has already failed the queue item and reported it
			logger.warn(
				{ queueItemId: row.id, error: debridErrorMessage(error, 'Import failed') },
				'Debrid album import failed'
			);
			return;
		}

		if (removeAfterImport) await this.removeFromProvider(row, adapter);
	}

	private async removeFromProvider(row: QueueRow, adapter: DebridAdapter): Promise<void> {
		try {
			await adapter.delete(row.downloadId);
		} catch (error) {
			const warning = `Provider cleanup failed: ${debridErrorMessage(error, 'Delete failed')}`;
			await db
				.update(downloadQueue)
				.set({ errorMessage: redactDebridDiagnostic(warning) })
				.where(eq(downloadQueue.id, row.id))
				.run();
			logger.warn({ queueItemId: row.id, error: warning }, 'Provider cleanup failed after import');
		}
	}

	private async materialize(
		materializer: DebridFileMaterializer,
		providerItemId: string,
		providerFileId: string,
		expectedSize: number,
		plan: { fileName: string; relativePath: string; finalPath: string },
		rootPath: string
	): Promise<Awaited<ReturnType<DebridFileMaterializer['materialize']>> | ExistingReceipt> {
		try {
			const existing = await stat(plan.finalPath);
			if (existing.isFile()) {
				if (existing.size !== expectedSize) throw new Error('Existing file size does not match');
				return {
					finalPath: plan.finalPath,
					sizeBytes: existing.size,
					createdByAttempt: false,
					replacedExisting: false
				};
			}
		} catch (error) {
			if (!isNodeError(error) || error.code !== 'ENOENT') throw error;
		}
		return materializer.materialize({
			providerItemId,
			providerFileId,
			providerSizeBytes: expectedSize,
			plan,
			rootPath,
			signal: this.controller?.signal
		});
	}

	private async mediaContext(row: QueueRow) {
		if (row.movieId) {
			const [movie] = await db.select().from(movies).where(eq(movies.id, row.movieId)).limit(1);
			if (!movie?.rootFolderId) return;
			const [root] = await db
				.select()
				.from(rootFolders)
				.where(eq(rootFolders.id, movie.rootFolderId))
				.limit(1);
			if (!root) return;
			const { multiQuality } = await resolveMovieMultiQuality(
				movie.desiredQualities,
				movie.scoringProfileId
			);
			return {
				mediaType: 'movie' as const,
				rootPath: root.path,
				media: {
					type: 'movie' as const,
					movie: {
						id: movie.id,
						title: movie.title,
						originalTitle: movie.originalTitle ?? null,
						year: movie.year ?? null,
						tmdbId: movie.tmdbId,
						imdbId: movie.imdbId ?? null,
						collectionName: movie.collectionName ?? null,
						versions: multiQuality
							? {
									resolution: row.quality?.resolution,
									existingFiles: await db
										.select()
										.from(movieFiles)
										.where(eq(movieFiles.movieId, movie.id))
								}
							: undefined,
						path: movie.path
					}
				}
			};
		}
		if (!row.seriesId) return;
		const [show] = await db.select().from(series).where(eq(series.id, row.seriesId)).limit(1);
		if (!show?.rootFolderId) return;
		const [root] = await db
			.select()
			.from(rootFolders)
			.where(eq(rootFolders.id, show.rootFolderId))
			.limit(1);
		if (!root) return;
		const episodeRows = await db
			.select()
			.from(episodes)
			.where(eq(episodes.seriesId, row.seriesId))
			.all();
		return {
			mediaType: 'series' as const,
			rootPath: root.path,
			media: {
				type: 'series' as const,
				series: {
					id: show.id,
					title: show.title,
					originalTitle: show.originalTitle ?? null,
					year: show.year ?? null,
					tmdbId: show.tmdbId ?? null,
					tvdbId: show.tvdbId ?? null,
					imdbId: show.imdbId ?? null,
					path: show.path,
					seriesType: show.seriesType ?? null,
					seasonFolder: show.seasonFolder ?? null
				},
				episodes: episodeRows.map((episode) => ({
					id: episode.id,
					seasonNumber: episode.seasonNumber,
					episodeNumber: episode.episodeNumber,
					title: episode.title ?? null,
					absoluteEpisodeNumber: episode.absoluteEpisodeNumber ?? null,
					airDate: episode.airDate ?? null
				}))
			}
		};
	}

	private async retry(id: string, priorStatus: string, message: string): Promise<void> {
		await db
			.update(downloadQueue)
			.set({
				status: priorStatus === 'downloading' ? 'downloading' : 'queued',
				errorMessage: redactDebridDiagnostic(message),
				lastAttemptAt: new Date().toISOString()
			})
			.where(eq(downloadQueue.id, id))
			.run();
	}

	private async reconcileFailedHistory(): Promise<void> {
		const failedRows = await db
			.select({ id: downloadQueue.id, errorMessage: downloadQueue.errorMessage })
			.from(downloadQueue)
			.where(and(eq(downloadQueue.protocol, 'debrid'), eq(downloadQueue.status, 'failed')))
			.all();
		for (const row of failedRows) {
			await getDownloadMonitor().markFailed(row.id, row.errorMessage ?? 'Debrid download failed');
		}
	}

	private async fail(id: string, message: string): Promise<void> {
		const safeMessage = redactDebridDiagnostic(message);
		await getDownloadMonitor().markFailed(id, safeMessage);
		logger.warn({ queueItemId: id, error: safeMessage }, 'Debrid queue item failed');
	}

	/**
	 * The provider has given up on the transfer and blames the release. As
	 * after a failed client download, it is blocklisted, and an automatic grab
	 * is searched for again.
	 */
	private async failRelease(row: QueueRow, message: string): Promise<void> {
		await this.fail(row.id, message);
		if (!row.infoHash && !row.title) return;

		const monitor = getDownloadMonitor();
		// Removed from the queue while the provider was asked: the user's decision
		if (!(await monitor.getQueueItem(row.id))) return;
		try {
			const blocklistHours = await monitor.getStalledBlocklistHours();
			const albumId = albumIdOfMediaItem(row.mediaItemId);
			if (!(await this.keepExistingEntries(row, albumId, blocklistHours))) {
				blocklistService.addToBlocklist(
					{
						title: row.title,
						infoHash: row.infoHash ?? undefined,
						indexerId: row.indexerId ?? undefined,
						quality: row.quality ?? undefined,
						size: row.size ?? undefined,
						protocol: row.protocol
					},
					{
						movieId: row.movieId ?? undefined,
						seriesId: row.seriesId ?? undefined,
						episodeIds: row.episodeIds ?? undefined,
						albumId,
						reason: 'download_failed',
						message: redactDebridDiagnostic(message),
						expiresInHours: blocklistHours > 0 ? blocklistHours : undefined
					}
				);
			}
		} catch (error) {
			logger.warn(
				{ queueItemId: row.id, error: debridErrorMessage(error, 'Blocklisting failed') },
				'Failed to add failed release to blocklist'
			);
			return;
		}

		// Without the entry a search would only find the same release again
		if (row.isAutomatic) void monitor.researchAfterFailure(row, { manual: false });
	}

	/**
	 * An active entry that is already there for this release stays, with its
	 * reason, message and indexer: addToBlocklist() would delete it, and the
	 * indexer of the row may be another one or gone. Only the end is moved, and
	 * only when every such entry is of a failed download that ends sooner than a
	 * new one would. Title, hash and indexer are compared the way addToBlocklist()
	 * finds what it replaces. Returns false when there is no such entry.
	 */
	private async keepExistingEntries(
		row: QueueRow,
		albumId: string | undefined,
		blocklistHours: number
	): Promise<boolean> {
		const hours = blocklistHours > 0 ? blocklistHours : null;
		const newEnd = hours ? Date.now() + hours * 60 * 60_000 : Infinity;
		const active = await blocklistService.getBlocklist({
			movieId: row.movieId ?? undefined,
			seriesId: row.seriesId ?? undefined,
			albumId,
			activeOnly: true,
			limit: Number.MAX_SAFE_INTEGER
		});
		const matching = active.filter(
			(entry) =>
				entry.title === row.title &&
				(row.infoHash
					? entry.infoHash === row.infoHash
					: !row.indexerId || !entry.indexerId || entry.indexerId === row.indexerId)
		);
		const allEndSooner = matching.every(
			(entry) =>
				entry.reason === 'download_failed' &&
				entry.expiresAt &&
				Date.parse(entry.expiresAt) < newEnd
		);
		if (allEndSooner) {
			for (const entry of matching) await blocklistService.updateExpiry(entry.id, hours);
		}
		return matching.length > 0;
	}
}

let instance: DebridPollService | null = null;

export function getDebridPollService(): DebridPollService {
	return (instance ??= new DebridPollService());
}

export function resetDebridPollService(): void {
	instance = null;
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
	return error instanceof Error && 'code' in error;
}
