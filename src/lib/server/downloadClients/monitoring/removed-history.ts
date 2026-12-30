/** The history record of a queue row that is taken out of the queue. */

import { and, desc, eq } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { downloadHistory, downloadQueue } from '#lib/server/db/schema.js';

/**
 * Keep one record of the attempt: the one of its failure turns into "removed",
 * without one a new record is written.
 *
 * @param reason - shown with the record; empty when the user removed the row
 */
export async function writeRemovedHistory(
	queueItem: typeof downloadQueue.$inferSelect,
	reason: string | null = null
): Promise<void> {
	if (queueItem.status === 'failed') {
		const historyConditions = [
			eq(downloadHistory.status, 'failed'),
			eq(downloadHistory.title, queueItem.title)
		];

		if (queueItem.addedAt) {
			historyConditions.push(eq(downloadHistory.grabbedAt, queueItem.addedAt));
		}

		if (queueItem.downloadId) {
			historyConditions.push(eq(downloadHistory.downloadId, queueItem.downloadId));
		}

		if (queueItem.downloadClientId) {
			historyConditions.push(eq(downloadHistory.downloadClientId, queueItem.downloadClientId));
		}

		const existingFailedHistory = await db
			.select({ id: downloadHistory.id })
			.from(downloadHistory)
			.where(and(...historyConditions))
			.orderBy(desc(downloadHistory.createdAt))
			.limit(1)
			.get();

		if (existingFailedHistory) {
			await db
				.update(downloadHistory)
				.set({
					status: 'removed',
					statusReason: reason,
					size: queueItem.size,
					quality: queueItem.quality,
					releaseGroup: queueItem.releaseGroup,
					infoHash: queueItem.infoHash,
					completedAt: queueItem.completedAt
				})
				.where(eq(downloadHistory.id, existingFailedHistory.id));
			return;
		}
	}

	await db.insert(downloadHistory).values({
		downloadClientId: queueItem.downloadClientId,
		downloadId: queueItem.downloadId,
		title: queueItem.title,
		status: 'removed',
		statusReason: reason,
		movieId: queueItem.movieId,
		seriesId: queueItem.seriesId,
		seasonNumber: queueItem.seasonNumber,
		episodeIds: queueItem.episodeIds,
		indexerId: queueItem.indexerId,
		indexerName: queueItem.indexerName,
		protocol: queueItem.protocol,
		size: queueItem.size,
		quality: queueItem.quality,
		releaseGroup: queueItem.releaseGroup,
		isUpgrade: queueItem.isUpgrade,
		grabReason: queueItem.grabReason,
		infoHash: queueItem.infoHash,
		grabbedAt: queueItem.addedAt,
		completedAt: queueItem.completedAt,
		importedAt: queueItem.importedAt,
		createdAt: new Date().toISOString()
	});
}
