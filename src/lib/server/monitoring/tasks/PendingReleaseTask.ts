/**
 * PendingReleaseTask
 *
 * Processes releases that have been waiting for their delay period to expire.
 * Part of the delay profiles feature that allows waiting for better releases.
 *
 * Runs periodically to:
 * 1. Check for pending releases past their processAt time
 * 2. Take the best release that waits for the same movie or episodes, whether
 *    its own wait is over or not: the delay is there to let it come
 * 3. Settle the others: they are not needed any more, which is not a failure
 *    (what cannot be downloaded yet goes on waiting)
 * 4. Clean up expired/superseded entries
 */

import { db } from '#lib/server/db/index.js';
import {
	episodeFiles,
	episodes,
	indexers,
	movieFiles,
	movies,
	series
} from '#lib/server/db/schema.js';
import { eq, inArray } from 'drizzle-orm';
import {
	coversTarget,
	delayProfileService,
	sharesTarget,
	type PendingRelease
} from '../specifications/DelaySpecification.js';
import { EpisodeMonitoredSpecification } from '../specifications/MonitoredSpecification.js';
import { blocklistService } from '../specifications/BlocklistSpecification.js';
import { computeMovieQualitySlot } from '#lib/server/acquisition/slot-keys.js';
import { mediaOccupancyService } from '#lib/server/acquisition/MediaOccupancyService.js';
import { getDownloadClientManager } from '#lib/server/downloadClients/DownloadClientManager.js';
import { grabService } from '#lib/server/downloads/GrabService.js';
import type { GrabTarget } from '#lib/server/downloads/grab-types.js';
import type { Resolution } from '#lib/server/indexers/parser/types.js';
import { createChildLogger } from '#lib/logging/index.js';
import type { TaskResult } from '../MonitoringScheduler.js';
import type { TaskExecutionContext } from '#lib/server/tasks/TaskExecutionContext.js';
import { TaskCancelledException } from '#lib/server/tasks/TaskCancelledException.js';

const logger = createChildLogger({ module: 'PendingReleaseTask', logDomain: 'monitoring' });

/**
 * Statistics for pending release processing
 */
interface ProcessingStats {
	processed: number;
	grabbed: number;
	expired: number;
	superseded: number;
	failed: number;
}

/**
 * Execute the pending release processing task
 * @param ctx - Execution context for cancellation support and activity tracking
 */
export async function executePendingReleaseTask(
	ctx: TaskExecutionContext | null
): Promise<TaskResult> {
	const startTime = Date.now();
	const taskHistoryId = ctx?.historyId;
	logger.info({ taskHistoryId }, '[PendingReleaseTask] Starting pending release processing');

	const stats: ProcessingStats = {
		processed: 0,
		grabbed: 0,
		expired: 0,
		superseded: 0,
		failed: 0
	};

	try {
		// Check for cancellation before starting
		ctx?.checkCancelled();

		// Get releases ready to process
		const readyReleases = await delayProfileService.getReadyReleases();
		logger.info({ count: readyReleases.length }, '[PendingReleaseTask] Found ready releases');

		// Process releases with cancellation support
		const releases = ctx ? ctx.iterate(readyReleases) : readyReleases;
		const failed: PendingRelease[] = [];
		const unavailable: UnavailableProtocols = new Set();
		for await (const release of releases) {
			// The next best one has its turn in the next run: an indexer that is away
			// would otherwise put every one of them on the blocklist now.
			if (failed.some((other) => sharesTarget(other, release))) continue;
			stats.processed++;

			try {
				if (!(await processRelease(release, stats, unavailable))) failed.push(release);
			} catch (error) {
				stats.failed++;
				logger.error(
					{
						id: release.id,
						title: release.title,
						error
					},
					'[PendingReleaseTask] Failed to process release'
				);
			}
		}

		// Cleanup old releases (older than 72 hours)
		await delayProfileService.cleanupOldReleases(72);

		const duration = Date.now() - startTime;
		logger.info({ stats, durationMs: duration }, '[PendingReleaseTask] Completed');

		return {
			taskType: 'pendingRelease',
			itemsProcessed: stats.processed,
			itemsGrabbed: stats.grabbed,
			errors: stats.failed,
			executedAt: new Date(startTime)
		};
	} catch (error) {
		if (TaskCancelledException.isTaskCancelled(error)) throw error;
		const duration = Date.now() - startTime;
		logger.error({ err: error, durationMs: duration }, '[PendingReleaseTask] Task failed');

		return {
			taskType: 'pendingRelease',
			itemsProcessed: stats.processed,
			itemsGrabbed: stats.grabbed,
			errors: stats.failed + 1,
			executedAt: new Date(startTime)
		};
	}
}

/** What the wait was for, as it is now. */
interface TargetState {
	target: GrabTarget;
	/** The item has a file already: only a better release may replace it. */
	hasFile: boolean;
	tmdbId: number;
	/** Movies wanted in several qualities have one place for each of them. */
	slotOf(resolution: string | undefined): Promise<string>;
}

/** Protocols whose client did not answer in this run: asking again takes a while. */
type UnavailableProtocols = Set<string>;

async function isUnavailable(
	protocol: string,
	unavailable: UnavailableProtocols
): Promise<boolean> {
	if (protocol !== 'torrent' && protocol !== 'usenet') return false;
	if (unavailable.has(protocol)) return true;
	if (!(await getDownloadClientManager().isProtocolUnavailable(protocol))) return false;
	unavailable.add(protocol);
	return true;
}

/**
 * Whether a release has to wait longer, for a reason that is not its own: its
 * download client is away, or one of the episodes of a pack is being downloaded
 * while others still have nothing.
 */
async function mustWait(
	{ protocol }: PendingRelease,
	{ target }: TargetState,
	unavailable: UnavailableProtocols
): Promise<string | undefined> {
	if (await isUnavailable(protocol, unavailable)) return 'No download client answers';
	if (target.type !== 'series') return undefined;
	const { occupied } = await mediaOccupancyService.check(target, { isUpgrade: true });
	return occupied ? 'Some of its episodes are being downloaded' : undefined;
}

/**
 * Process a pending release whose wait is over: grabs the best one that waits for
 * the same thing, and settles those that are not needed any more. Returns false
 * when a download could not be started.
 */
async function processRelease(
	ready: PendingRelease,
	stats: ProcessingStats,
	unavailable: UnavailableProtocols
): Promise<boolean> {
	const waiting = await delayProfileService.getPendingForTarget(ready);
	// Settled earlier in this run, along with a better one.
	if (!waiting.some((release) => release.id === ready.id)) return true;

	const state = await readTarget(ready);
	if ('gone' in state) {
		logger.debug(
			{ releaseId: ready.id, reason: state.gone },
			'[PendingReleaseTask] Release not needed any more, expiring'
		);
		await delayProfileService.markAsExpired(ready.id);
		stats.expired++;
		return true;
	}

	const slot = await state.slotOf(ready.quality?.resolution);
	const candidates: PendingRelease[] = [];
	for (const release of waiting) {
		// A better one takes its place only if nothing is lost with it.
		const better = release.score > ready.score && coversTarget(release, ready);
		if (release.id !== ready.id && !better) continue;
		if ((await state.slotOf(release.quality?.resolution)) === slot) candidates.push(release);
	}

	for (const release of candidates) {
		const current = release.id === ready.id ? state : await readTarget(release);
		const obstacle = 'gone' in current ? undefined : await mustWait(release, current, unavailable);
		if (obstacle) {
			logger.debug(
				{ releaseId: release.id, title: release.title, reason: obstacle },
				'[PendingReleaseTask] Pending release goes on waiting'
			);
			continue;
		}

		const result =
			'gone' in current
				? { outcome: 'rejected' as const, reason: current.gone }
				: await grabPendingRelease(release, current);

		if (result.outcome === 'grabbed') {
			const superseded = await settleGrabbed(release, state);
			stats.grabbed++;
			stats.superseded += superseded;
			logger.info(
				{ releaseId: release.id, title: release.title, superseded },
				'[PendingReleaseTask] Successfully grabbed pending release'
			);
			return true;
		}

		if (result.outcome === 'failed' && (await isUnavailable(release.protocol, unavailable))) {
			// The client went away: the release did nothing wrong.
			logger.warn(
				{ releaseId: release.id, title: release.title, error: result.reason },
				'[PendingReleaseTask] Download client unavailable, trying again later'
			);
			return false;
		}

		await delayProfileService.markAsExpired(release.id);
		stats.expired++;

		if (result.outcome === 'rejected') {
			// Not wanted now, for instance because the item is downloading: there is
			// nothing wrong with the release, which a later search may want again.
			logger.debug(
				{ releaseId: release.id, title: release.title, reason: result.reason },
				'[PendingReleaseTask] Pending release rejected, expiring'
			);
			continue;
		}

		await blocklistService.addToBlocklist(
			{
				title: release.title,
				infoHash: release.infoHash ?? undefined,
				indexerId: release.indexerId ?? undefined,
				quality: release.quality ?? undefined,
				size: release.size ?? undefined,
				protocol: release.protocol
			},
			{
				movieId: release.movieId ?? undefined,
				seriesId: release.seriesId ?? undefined,
				episodeIds: release.episodeIds ?? undefined,
				reason: 'download_failed',
				message: result.reason,
				expiresInHours: 24 // Short expiry for transient errors
			}
		);
		logger.warn(
			{ releaseId: release.id, title: release.title, error: result.reason },
			'[PendingReleaseTask] Failed to grab pending release, blocklisted'
		);
		return false;
	}
	return true;
}

/**
 * Mark a release as grabbed, and those that waited for the same thing as not
 * needed any more. Returns how many those are.
 */
async function settleGrabbed(release: PendingRelease, state: TargetState): Promise<number> {
	await delayProfileService.markAsGrabbed(release.id);

	const slot = await state.slotOf(release.quality?.resolution);
	const others: string[] = [];
	for (const other of await delayProfileService.getPendingForTarget(release)) {
		if (!coversTarget(release, other)) continue;
		if ((await state.slotOf(other.quality?.resolution)) === slot) others.push(other.id);
	}
	await delayProfileService.markAsSuperseded(others, release.title);
	return others.length;
}

export type GrabNowResult =
	{ outcome: 'grabbed' } | { outcome: 'not_waiting' | 'rejected' | 'failed'; reason: string };

/**
 * Grab a held release before its wait is over, because a person asked for it. Only
 * the wait is skipped: the search that held it was automatic, and as a manual grab
 * it would lose its debrid routing and its claim to a missing audio language. One
 * that cannot be grabbed keeps its place: it may work later, and blocking it is
 * for the person to decide.
 */
export async function grabPendingReleaseNow(id: string): Promise<GrabNowResult> {
	const release = await delayProfileService.getPendingRelease(id);
	if (!release) return { outcome: 'not_waiting', reason: 'The release is not waiting any more' };

	const state = await readTarget(release);
	if ('gone' in state) return { outcome: 'rejected', reason: state.gone };

	const result = await grabPendingRelease(release, state);
	if (result.outcome !== 'grabbed') {
		logger.info(
			{ releaseId: id, title: release.title, outcome: result.outcome, reason: result.reason },
			'[PendingReleaseTask] Pending release could not be grabbed by hand'
		);
		return result;
	}

	const superseded = await settleGrabbed(release, state);
	logger.info(
		{ releaseId: id, title: release.title, superseded },
		'[PendingReleaseTask] Pending release grabbed by hand'
	);
	return result;
}

/**
 * Whether nobody wants any of the episodes now, by their own switch or that of
 * their season. A pack is still wanted for the sake of a single one.
 */
async function areAllUnmonitored(
	show: typeof series.$inferSelect,
	episodeIds: string[]
): Promise<boolean> {
	if (episodeIds.length === 0) return false;
	const rows = await db.query.episodes.findMany({ where: inArray(episodes.id, episodeIds) });
	const monitoredSpec = new EpisodeMonitoredSpecification();
	for (const episode of rows) {
		if ((await monitoredSpec.isSatisfied({ series: show, episode })).accepted) return false;
	}
	return rows.length > 0;
}

/**
 * Look the target of a release up, or tell why nothing is to be grabbed for it.
 */
async function readTarget(release: PendingRelease): Promise<TargetState | { gone: string }> {
	const heldAt = Date.parse(release.addedAt ?? '') || 0;
	const cameSince = (file: { dateAdded: string | null }) =>
		(Date.parse(file.dateAdded ?? '') || 0) > heldAt;

	if (release.movieId) {
		const movie = await db.query.movies.findFirst({ where: eq(movies.id, release.movieId) });
		if (!movie) return { gone: 'Movie no longer exists' };
		if (!movie.monitored) return { gone: 'Movie no longer monitored' };

		const slotOf = (resolution: string | undefined) =>
			computeMovieQualitySlot(
				movie.desiredQualities,
				movie.scoringProfileId,
				resolution as Resolution | undefined
			);
		const files = await db.query.movieFiles.findMany({
			where: eq(movieFiles.movieId, movie.id),
			columns: { dateAdded: true, quality: true }
		});
		const slot = await slotOf(release.quality?.resolution);
		for (const file of files) {
			if (cameSince(file) && (await slotOf(file.quality?.resolution)) === slot) {
				return { gone: 'Movie got a file during the wait' };
			}
		}

		return {
			target: { type: 'movie', movieId: movie.id },
			hasFile: files.length > 0,
			tmdbId: movie.tmdbId,
			slotOf
		};
	}

	if (!release.seriesId) return { gone: 'No media target for pending release' };
	const show = await db.query.series.findFirst({ where: eq(series.id, release.seriesId) });
	if (!show) return { gone: 'Series no longer exists' };
	if (!show.monitored) return { gone: 'Series no longer monitored' };

	const wanted = release.episodeIds ?? [];
	if (await areAllUnmonitored(show, wanted)) return { gone: 'Episodes no longer monitored' };

	const files = await db.query.episodeFiles.findMany({
		where: eq(episodeFiles.seriesId, show.id),
		columns: { dateAdded: true, episodeIds: true }
	});
	const covering = (id: string) => files.filter((file) => file.episodeIds?.includes(id));
	if (wanted.length > 0 && wanted.every((id) => covering(id).some(cameSince))) {
		return { gone: 'All episodes got a file during the wait' };
	}

	return {
		// Preserve the FULL delayed scope: collapsing a season/multi-episode
		// pack to its first episode weakens identity checks and lets sibling
		// episodes be grabbed concurrently for what is one acquisition.
		target:
			wanted.length === 1
				? { type: 'episode', episodeId: wanted[0], seriesId: show.id }
				: { type: 'series', seriesId: show.id, episodeIds: wanted },
		hasFile: wanted.some((id) => covering(id).length > 0),
		tmdbId: show.tmdbId,
		slotOf: async () => 'episodes'
	};
}

/**
 * Attempt to grab a pending release via the full GrabService pipeline (with delay skipped).
 */
async function grabPendingRelease(
	release: PendingRelease,
	{ target, hasFile, tmdbId }: TargetState
): Promise<{ outcome: 'grabbed' } | { outcome: 'rejected' | 'failed'; reason: string }> {
	try {
		if (!release.downloadUrl && !release.magnetUrl) {
			return { outcome: 'rejected', reason: 'No download URL or magnet for release' };
		}

		const indexer = release.indexerId
			? await db.query.indexers.findFirst({
					where: eq(indexers.id, release.indexerId),
					columns: { name: true }
				})
			: undefined;

		const result = await grabService.grab({
			release: {
				title: release.title,
				infoHash: release.infoHash ?? undefined,
				downloadUrl: release.downloadUrl ?? undefined,
				magnetUrl: release.magnetUrl ?? undefined,
				indexerId: release.indexerId ?? undefined,
				indexerName: indexer?.name,
				size: release.size ?? undefined,
				protocol: (release.protocol as 'torrent' | 'usenet' | 'streaming') ?? 'torrent',
				publishDate: release.publishDate ? new Date(release.publishDate) : undefined,
				minimumRatio: release.minimumRatio ?? undefined,
				minimumSeedTime: release.minimumSeedTime ?? undefined,
				// The release was matched to this item before it was held, maybe by
				// an ID that is not kept: a localized title alone could fail here.
				tmdbId
			},
			target,
			options: {
				force: false,
				skipBlocklist: false,
				allowSidegrade: false,
				isAutomatic: true,
				isUpgrade: hasFile,
				grabReason: release.grabReason ?? undefined,
				skipDelay: true
			}
		});

		if (result.success) return { outcome: 'grabbed' };
		if (!result.decision.accepted) {
			return { outcome: 'rejected', reason: result.decision.reason };
		}
		return { outcome: 'failed', reason: result.error ?? 'Grab failed' };
	} catch (error) {
		return { outcome: 'failed', reason: error instanceof Error ? error.message : 'Unknown error' };
	}
}
