/**
 * Radarr/Sonarr-compatible `history/failed/{id}`: the client found out that a
 * release is bad after its import. The release is blocklisted through
 * Cinephage's own history route and its media searched again right away, what
 * real Radarr/Sonarr do with "redownload failed" on.
 *
 * The failure becomes a history entry of its own, next to the grab and import
 * it is about: clients look for it by the same download id.
 *
 * The library file stays. The search only takes an upgrade over it; a client
 * that finds nothing was grabbed deletes the file and searches itself.
 */

import { and, eq, isNull } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { downloadHistory } from '#lib/server/db/schema.js';
import { getEntityIdForArrId } from './ArrIdMappingService.js';
import { searchMediaFromArr } from './command.js';
import { episodeIdsOf, loadImportedFiles } from './history.js';
import type { ArrAppName } from './systemStatus.js';

/** A release that failed, from its history entry or its place in the queue. */
type FailedRelease = Omit<
	typeof downloadHistory.$inferInsert,
	'id' | 'status' | 'statusReason' | 'episodeIds' | 'grabbedAt' | 'createdAt'
>;

/**
 * Record that a download was marked as failed. It has no `grabbedAt`: that
 * belongs to the entry of the grab, and tells the two apart.
 */
export async function recordFailure(row: FailedRelease, episodeIds: string[]): Promise<void> {
	if (row.downloadId) {
		const recorded = await db
			.select({ id: downloadHistory.id })
			.from(downloadHistory)
			.where(
				and(
					eq(downloadHistory.downloadId, row.downloadId),
					eq(downloadHistory.title, row.title),
					eq(downloadHistory.status, 'failed'),
					isNull(downloadHistory.grabbedAt)
				)
			)
			.get();
		if (recorded) return;
	}
	await db.insert(downloadHistory).values({
		downloadClientId: row.downloadClientId,
		downloadClientName: row.downloadClientName,
		downloadId: row.downloadId,
		infoHash: row.infoHash,
		title: row.title,
		indexerId: row.indexerId,
		indexerName: row.indexerName,
		protocol: row.protocol,
		mediaItemId: row.mediaItemId,
		movieId: row.movieId,
		seriesId: row.seriesId,
		episodeIds: episodeIds.length > 0 ? episodeIds : null,
		seasonNumber: row.seasonNumber,
		status: 'failed',
		statusReason: 'Marked as failed through the Radarr/Sonarr API',
		size: row.size,
		quality: row.quality,
		releaseGroup: row.releaseGroup
	});
}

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

	const episodeIds = episodeIdsOf(row, (await loadImportedFiles([row])).get(row.id));
	if (row.status !== 'failed') await recordFailure(row, episodeIds);
	await searchMediaFromArr(appName, { movieId: row.movieId, episodeIds });
	return { status: 200, body: {} };
}
