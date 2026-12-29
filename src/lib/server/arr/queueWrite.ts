/**
 * Radarr/Sonarr-compatible queue removal.
 *
 * Reuses Cinephage's real `DELETE /api/queue/{id}` via SvelteKit's internal
 * `event.fetch` (see libraryWrite.ts for why this layer calls through the
 * real route instead of reimplementing it) - so a bulk removal gets the
 * exact same download-client removal, blocklist, and history handling as
 * the single-item delete, not a parallel reimplementation of it.
 */

import { eq } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { downloadQueue } from '#lib/server/db/schema.js';
import { getEntityIdForArrId } from './ArrIdMappingService.js';
import { searchMediaFromArr } from './command.js';
import { recordFailure } from './historyWrite.js';
import type { ArrAppName } from './systemStatus.js';
import { createChildLogger } from '#lib/logging/index.js';

const logger = createChildLogger({ module: 'ArrQueueWrite', logDomain: 'system' });

type FetchFn = typeof fetch;

export interface QueueRemoveOptions {
	removeFromClient?: boolean;
	blocklist?: boolean;
}

/**
 * Remove a single queue item by its arr-surrogate id.
 * An unknown id, or one that 404s against the real route (already removed -
 * e.g. by an earlier id in the same bulk batch, or completed/imported
 * between the client's list and delete calls), is not a failure worth
 * surfacing: the end state the caller wants (item gone) already holds. Any
 * other failure is logged but still doesn't fail the batch - one stuck
 * download client shouldn't block removing the rest of the ids.
 */
export async function removeQueueItemFromArr(
	fetchFn: FetchFn,
	arrId: number,
	options: QueueRemoveOptions
): Promise<void> {
	const queueId = await getEntityIdForArrId('queue', arrId);
	if (!queueId) return;

	const params = new URLSearchParams({
		removeFromClient: options.removeFromClient === false ? 'false' : 'true'
	});
	if (options.blocklist) params.set('blocklist', 'true');

	const response = await fetchFn(`/api/queue/${queueId}?${params}`, { method: 'DELETE' });
	if (!response.ok && response.status !== 404) {
		logger.warn(
			{ arrId, queueId, status: response.status },
			'Bulk queue removal failed for one item against the real route'
		);
	}
}

/**
 * DELETE /queue/{id}. Unlike a bulk removal it answers for its one item: 404
 * when it is not in the queue, and the real route's own refusal. As in real
 * Radarr/Sonarr, a blocklisted release is searched for again unless the client
 * asks to skip that; without its blocklist entry the search would find the same
 * release, so then there is none. The failure becomes a history entry, which
 * the removal alone does not leave. Removing from the client takes the
 * downloaded data along, also as in Radarr/Sonarr; a client that could not be
 * reached still has the download, and the answer says so.
 */
export async function deleteQueueItemFromArr(
	fetchFn: FetchFn,
	appName: ArrAppName,
	arrId: number,
	options: QueueRemoveOptions & { skipRedownload: boolean }
): Promise<{ status: number; body: unknown }> {
	const queueId = await getEntityIdForArrId('queue', arrId);
	const item = queueId
		? await db.select().from(downloadQueue).where(eq(downloadQueue.id, queueId)).get()
		: undefined;
	if (!item || !(appName === 'Radarr' ? item.movieId : item.seriesId)) {
		return { status: 404, body: { message: 'Queue item not found' } };
	}

	const removeFromClient = String(options.removeFromClient !== false);
	const params = new URLSearchParams({ removeFromClient, deleteFiles: removeFromClient });
	if (options.blocklist) params.set('blocklist', 'true');
	const response = await fetchFn(`/api/queue/${item.id}?${params}`, { method: 'DELETE' });
	const body = await response.json().catch(() => ({}));
	if (!response.ok) {
		return {
			status: response.status,
			body: { message: body.message ?? body.error ?? 'Failed to remove queue item' }
		};
	}

	if (options.blocklist && body.blocklisted !== true) {
		return {
			status: 500,
			body: { message: 'Removed from the queue, but the release could not be blocklisted' }
		};
	}

	if (options.blocklist) {
		await recordFailure(item, item.episodeIds ?? []);
		if (!options.skipRedownload) await searchMediaFromArr(appName, item);
	}

	// Without an id there never was a download in the client.
	if (body.removedFromClient === false && (item.downloadId || item.infoHash)) {
		return {
			status: 500,
			body: { message: 'Removed from the queue, but the download client could not be reached' }
		};
	}
	return { status: 200, body: {} };
}

/** Remove every id in a bulk request. */
export async function removeQueueItemsFromArr(
	fetchFn: FetchFn,
	arrIds: number[],
	options: QueueRemoveOptions
): Promise<void> {
	for (const arrId of arrIds) {
		await removeQueueItemFromArr(fetchFn, arrId, options);
	}
}
