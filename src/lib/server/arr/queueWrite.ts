/**
 * Radarr/Sonarr-compatible queue removal.
 *
 * Reuses Cinephage's real `DELETE /api/queue/{id}` via SvelteKit's internal
 * `event.fetch` (see libraryWrite.ts for why this layer calls through the
 * real route instead of reimplementing it) - so a bulk removal gets the
 * exact same download-client removal, blocklist, and history handling as
 * the single-item delete, not a parallel reimplementation of it.
 */

import { getEntityIdForArrId } from './ArrIdMappingService.js';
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
