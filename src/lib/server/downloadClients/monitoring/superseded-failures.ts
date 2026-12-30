/**
 * Failed downloads that another release has made up for.
 *
 * When a grab fails, the next release is tried and the failed row stays in the
 * queue. Once a release was imported there is nothing left to do about the ones
 * before it, but they kept counting as "needs attention" until someone removed
 * them one by one.
 *
 * Torrents are left out: their failed row is what keeps the torrent in the client
 * from counting as an orphan, which may be deleted.
 */

import { and, eq, inArray, ne } from 'drizzle-orm';
import { createChildLogger } from '#lib/logging/index.js';
import { computeMovieQualitySlot } from '#lib/server/acquisition/slot-keys.js';
import { db } from '#lib/server/db/index.js';
import { downloadClients, downloadQueue, episodes, movies } from '#lib/server/db/schema.js';
import type { Resolution } from '#lib/server/indexers/parser/types.js';
import type { QueueItem } from '#lib/types/queue.js';
import { getDownloadClientManager } from '../DownloadClientManager';
import { writeRemovedHistory } from './removed-history';

const logger = createChildLogger({ logDomain: 'monitoring' as const });

const REASON = 'Another release was imported';

type QueueRow = typeof downloadQueue.$inferSelect;
type Imported = Pick<QueueItem, 'id' | 'movieId' | 'seriesId' | 'quality'>;

/**
 * Close the failed rows for the media of `imported` that has its files now.
 *
 * @returns the ids of the rows that left the queue
 */
export async function closeSupersededFailures(imported: Imported): Promise<string[]> {
	const media = imported.movieId
		? eq(downloadQueue.movieId, imported.movieId)
		: imported.seriesId
			? eq(downloadQueue.seriesId, imported.seriesId)
			: null;
	if (!media) return [];

	const failed = await db
		.select()
		.from(downloadQueue)
		.where(
			and(
				media,
				eq(downloadQueue.status, 'failed'),
				ne(downloadQueue.protocol, 'torrent'),
				ne(downloadQueue.id, imported.id)
			)
		);
	if (failed.length === 0) return [];

	const done = imported.movieId
		? await withMovieFile(failed, imported.movieId, imported)
		: await withEveryEpisodeFile(failed);

	const closed: QueueRow[] = [];
	for (const row of done) {
		const { changes } = await db
			.update(downloadQueue)
			.set({ status: 'removed', errorMessage: REASON })
			// A retry may have taken the row up again by now.
			.where(and(eq(downloadQueue.id, row.id), eq(downloadQueue.status, 'failed')));
		if (changes === 0) continue;
		await writeRemovedHistory(row, REASON);
		closed.push(row);
	}
	if (closed.length > 0) {
		logger.info(
			{ importedId: imported.id, closed: closed.map((row) => row.title) },
			'Closed failed downloads that another release made up for'
		);
		// Not awaited: a slow client must not hold up the import.
		void removeFromClients(closed);
	}
	return closed.map((row) => row.id);
}

/** A movie that keeps several qualities can still miss the one that failed. */
async function withMovieFile(
	rows: QueueRow[],
	movieId: string,
	imported: Imported
): Promise<QueueRow[]> {
	const movie = await db
		.select({
			hasFile: movies.hasFile,
			desiredQualities: movies.desiredQualities,
			profileId: movies.scoringProfileId
		})
		.from(movies)
		.where(eq(movies.id, movieId))
		.get();
	if (!movie?.hasFile) return [];

	const slot = (quality: Imported['quality'] | QueueRow['quality']) =>
		computeMovieQualitySlot(
			movie.desiredQualities,
			movie.profileId,
			quality?.resolution as Resolution | undefined
		);
	const importedSlot = await slot(imported.quality);
	const slots = await Promise.all(rows.map((row) => slot(row.quality)));
	return rows.filter((_, index) => slots[index] === importedSlot);
}

/** A pack is only made up for once each of its episodes has a file. */
async function withEveryEpisodeFile(rows: QueueRow[]): Promise<QueueRow[]> {
	const ids = [...new Set(rows.flatMap((row) => row.episodeIds ?? []))];
	if (ids.length === 0) return [];
	const found = await db
		.select({ id: episodes.id })
		.from(episodes)
		.where(and(inArray(episodes.id, ids), eq(episodes.hasFile, true)));
	const withFile = new Set(found.map((episode) => episode.id));
	return rows.filter(
		(row) => row.episodeIds?.length && row.episodeIds.every((id) => withFile.has(id))
	);
}

/**
 * Take the failed jobs out of the history of a Usenet client that is cleaned
 * after an import anyway. Files are never deleted, and a job whose import failed
 * is left alone because it has some.
 */
async function removeFromClients(rows: QueueRow[]): Promise<void> {
	for (const row of rows) {
		if (row.protocol !== 'usenet' || row.importFailed || !row.downloadClientId) continue;
		try {
			const client = await db
				.select({ removeAfterImport: downloadClients.removeAfterImport })
				.from(downloadClients)
				.where(eq(downloadClients.id, row.downloadClientId))
				.get();
			if (!client?.removeAfterImport) continue;
			const instance = await getDownloadClientManager().getClientInstance(row.downloadClientId);
			await instance?.removeDownload(row.downloadId, false);
		} catch (error) {
			logger.debug(
				{ title: row.title, err: error },
				'Could not remove a failed download from its client'
			);
		}
	}
}
