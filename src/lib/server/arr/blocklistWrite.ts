/**
 * Radarr/Sonarr-compatible bulk blocklist removal.
 *
 * Reuses Cinephage's real `DELETE /api/settings/blocklist`, which already
 * accepts a batch of ids in one call - so this only has to translate arr
 * surrogate ids back to the real ones before making that one call.
 */

import { getEntityIdForArrId } from './ArrIdMappingService.js';
import { createChildLogger } from '#lib/logging/index.js';

const logger = createChildLogger({ module: 'ArrBlocklistWrite', logDomain: 'system' });

type FetchFn = typeof fetch;

/**
 * Remove every id in a bulk request. Ids that don't resolve to a real
 * blocklist entry are silently dropped (already gone); any other failure
 * from the real route is logged but doesn't throw.
 */
export async function removeBlocklistItemsFromArr(
	fetchFn: FetchFn,
	arrIds: number[]
): Promise<void> {
	const ids = (
		await Promise.all(arrIds.map((arrId) => getEntityIdForArrId('blocklist', arrId)))
	).filter((id): id is string => !!id);

	if (ids.length === 0) return;

	const response = await fetchFn('/api/settings/blocklist', {
		method: 'DELETE',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ ids })
	});

	if (!response.ok) {
		logger.warn(
			{ status: response.status, count: ids.length },
			'Bulk blocklist removal failed against the real route'
		);
	}
}
