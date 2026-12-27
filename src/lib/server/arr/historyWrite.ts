/**
 * Radarr/Sonarr-compatible `history/failed/{id}`: the client found out that a
 * release is bad after its import. The release is blocklisted through
 * Cinephage's own history route and its media searched again right away, what
 * real Radarr/Sonarr do with "redownload failed" on.
 *
 * The library file stays. The search only takes an upgrade over it; a client
 * that finds nothing was grabbed deletes the file and searches itself.
 */

import { eq } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { downloadHistory } from '#lib/server/db/schema.js';
import { getEntityIdForArrId } from './ArrIdMappingService.js';
import { searchMediaFromArr } from './command.js';
import { episodeIdsOf, loadImportedFiles } from './history.js';
import type { ArrAppName } from './systemStatus.js';

export async function markHistoryFailedFromArr(
	fetchFn: typeof fetch,
	appName: ArrAppName,
	arrId: number
): Promise<{ status: number; body: unknown }> {
	// See history.ts for the key: the row id comes before the first colon.
	const rowId = (await getEntityIdForArrId('history', arrId))?.split(':')[0];
	const row = rowId
		? await db.select().from(downloadHistory).where(eq(downloadHistory.id, rowId)).get()
		: undefined;
	if (!row || !(appName === 'Radarr' ? row.movieId : row.seriesId)) {
		return { status: 404, body: { message: 'History item not found' } };
	}

	const response = await fetchFn(`/api/queue/history/${row.id}/blocklist`, { method: 'POST' });
	if (!response.ok) {
		// Without the blocklist entry the search would find the same release.
		const body = await response.json().catch(() => ({}));
		return {
			status: response.status,
			body: { message: body.message ?? body.error ?? 'Failed to blocklist release' }
		};
	}

	await searchMediaFromArr(appName, {
		movieId: row.movieId,
		episodeIds: episodeIdsOf(row, (await loadImportedFiles([row])).get(row.id))
	});
	return { status: 200, body: {} };
}
