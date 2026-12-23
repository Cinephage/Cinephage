/**
 * Keeps the cleanup away from everything a torrent client still holds.
 *
 * People who seed must be able to turn a cleanup rule on without losing a
 * torrent. A client that does not answer makes this fail, and nothing is deleted.
 */

import { isAbsolute, relative, resolve } from 'node:path';
import { lstat } from 'node:fs/promises';
import { eq } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { downloadQueue } from '#lib/server/db/schema.js';
import {
	DownloadClientManager,
	getDownloadClientManager
} from '#lib/server/downloadClients/DownloadClientManager.js';
import { mapClientPathToLocal } from '#lib/server/downloadClients/monitoring/PathMapping.js';
import { ACTIVE_DOWNLOAD_STATUSES } from '#lib/types/queue.js';

function isWithin(path: string, folder: string): boolean {
	const rel = relative(folder, path);
	return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

export class TorrentGuard {
	private constructor(
		private readonly hashes: Set<string>,
		/** Where the clients keep their torrents, as this machine sees it. */
		private readonly paths: string[]
	) {}

	static async load(): Promise<TorrentGuard> {
		const hashes = new Set<string>();
		const paths: string[] = [];
		const manager = getDownloadClientManager();
		const clients = (await manager.getClients()).filter(
			({ enabled, implementation }) =>
				enabled && DownloadClientManager.getProtocolForImplementation(implementation) === 'torrent'
		);
		for (const client of clients) {
			const instance = await manager.getClientInstance(client.id);
			if (!instance) throw new Error(`The torrents of "${client.name}" could not be read`);
			for (const download of await instance.getDownloads()) {
				hashes.add(download.hash.toLowerCase());
				const local = mapClientPathToLocal(
					download.contentPath || download.savePath,
					client.downloadPathLocal,
					client.downloadPathRemote ?? null,
					client.tempPathLocal,
					client.tempPathRemote
				);
				if (local) paths.push(resolve(local));
			}
		}
		return new TorrentGuard(hashes, paths);
	}

	/**
	 * Why the downloads of a title forbid deleting its files, if they do. With
	 * `episodes`, only the downloads that hold one of them count.
	 */
	blockerForDownloads(ref: {
		movieId?: string;
		seriesId?: string;
		episodes?: { season: number; ids: string[] };
	}): 'seeding' | 'downloading' | null {
		const wanted = ref.episodes;
		const rows = db
			.select({
				status: downloadQueue.status,
				infoHash: downloadQueue.infoHash,
				downloadId: downloadQueue.downloadId,
				episodeIds: downloadQueue.episodeIds,
				seasonNumber: downloadQueue.seasonNumber
			})
			.from(downloadQueue)
			.where(
				ref.movieId
					? eq(downloadQueue.movieId, ref.movieId)
					: eq(downloadQueue.seriesId, ref.seriesId!)
			)
			.all()
			.filter(({ episodeIds, seasonNumber }) => {
				if (!wanted) return true;
				if (episodeIds?.length) return episodeIds.some((id) => wanted.ids.includes(id));
				return seasonNumber === null || seasonNumber === wanted.season;
			});
		for (const { infoHash, downloadId } of rows) {
			if (this.hashes.has((infoHash ?? downloadId).toLowerCase())) return 'seeding';
		}
		return rows.some(({ status }) =>
			(ACTIVE_DOWNLOAD_STATUSES as readonly string[]).includes(status)
		)
			? 'downloading'
			: null;
	}

	/**
	 * Why a file must stay. A file with several names, or one that is only a link,
	 * also lives in another folder - most often the torrent's: deleting this name
	 * would not free anything. One that cannot be found may be on a disk that is
	 * not there today.
	 */
	async blockerForFile(path: string): Promise<'seeding' | 'shared' | 'missing' | null> {
		const full = resolve(path);
		if (this.paths.some((torrent) => isWithin(full, torrent))) return 'seeding';
		const stats = await lstat(full).catch(() => null);
		if (!stats) return 'missing';
		return stats.isSymbolicLink() || stats.nlink > 1 ? 'shared' : null;
	}
}
