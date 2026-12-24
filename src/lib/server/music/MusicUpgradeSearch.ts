/**
 * Scheduled search for a better copy of albums that already have files.
 *
 * Off unless the album's profile names the rung to upgrade to: replacing a
 * collection means downloading it again. Runs with the video upgrade search and
 * shares the album's `last_searched_at` with the missing-album search as its
 * cooldown clock.
 */

import { and, eq, inArray, isNull, notInArray, or } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import {
	albums,
	artists,
	downloadQueue,
	monitoringHistory,
	rootFolders
} from '#lib/server/db/schema.js';
import { createChildLogger } from '#lib/logging/index.js';
import { autoSearchAlbum } from './MusicAutoSearch.js';
import { currentAlbumTier } from './album-quality.js';
import { musicProfileService } from './MusicProfileService.js';
import type { MusicSearchSummary } from './MusicMonitoringSearch.js';

const logger = createChildLogger({ module: 'MusicUpgradeSearch', logDomain: 'monitoring' });

const FINISHED_QUEUE_STATUSES = ['removed', 'failed', 'imported', 'seeding-imported'];

export interface MusicUpgradeOptions {
	ignoreCooldown?: boolean;
	cooldownHours?: number;
	taskHistoryId?: string;
}

export interface MusicUpgradeCandidate {
	id: string;
	title: string;
	artistName: string;
	mediaItemId: string;
	lastSearchedAt: string | null;
	/** Rung the album's files reach today. */
	tier: number;
}

/** Monitored albums whose files are below the rung their profile upgrades to. */
export function albumsToUpgrade(): MusicUpgradeCandidate[] {
	const rows = db
		.select({
			id: albums.id,
			title: albums.title,
			artistName: artists.name,
			mediaItemId: albums.mediaItemId,
			lastSearchedAt: albums.lastSearchedAt
		})
		.from(albums)
		.innerJoin(artists, eq(albums.artistId, artists.id))
		.leftJoin(rootFolders, eq(albums.rootFolderId, rootFolders.id))
		.where(
			and(
				eq(albums.monitored, true),
				eq(albums.hasFile, true),
				eq(artists.monitored, true),
				// The old files could not be removed from there.
				or(isNull(rootFolders.readOnly), eq(rootFolders.readOnly, false))
			)
		)
		.all();

	const wanted: MusicUpgradeCandidate[] = [];
	for (const row of rows) {
		const profile = musicProfileService.resolveForAlbum(row.id);
		if (profile.upgradeUntilTier === null || profile.upgradeUntilTier === undefined) continue;
		const tier = currentAlbumTier(profile, row.id);
		if (tier !== null && tier > profile.upgradeUntilTier) wanted.push({ ...row, tier });
	}
	return wanted;
}

export async function searchMusicUpgrades(
	signal?: AbortSignal,
	options: MusicUpgradeOptions = {}
): Promise<MusicSearchSummary> {
	const summary: MusicSearchSummary = { searched: 0, grabbed: 0, errors: 0, skipped: 0 };
	const wanted = albumsToUpgrade();
	if (wanted.length === 0) return summary;

	const downloading = new Set(
		db
			.select({ mediaItemId: downloadQueue.mediaItemId })
			.from(downloadQueue)
			.where(
				and(
					inArray(
						downloadQueue.mediaItemId,
						wanted.map((album) => album.mediaItemId)
					),
					notInArray(downloadQueue.status, FINISHED_QUEUE_STATUSES)
				)
			)
			.all()
			.map((row) => row.mediaItemId)
	);
	const cooldownEnd =
		options.ignoreCooldown || !options.cooldownHours
			? Infinity
			: Date.now() - options.cooldownHours * 60 * 60 * 1000;

	for (const album of wanted) {
		if (signal?.aborted) break;
		const lastSearched = album.lastSearchedAt ? Date.parse(album.lastSearchedAt) : 0;
		if (lastSearched > cooldownEnd || downloading.has(album.mediaItemId)) {
			summary.skipped++;
			continue;
		}

		summary.searched++;
		const result = await autoSearchAlbum(album, { betterThanTier: album.tier });
		const executedAt = new Date().toISOString();
		db.update(albums).set({ lastSearchedAt: executedAt }).where(eq(albums.id, album.id)).run();
		if (result.grabbed) summary.grabbed++;
		if (result.errorKind === 'error') summary.errors++;

		db.insert(monitoringHistory)
			.values({
				taskHistoryId: options.taskHistoryId,
				taskType: 'upgrade',
				mediaItemId: album.mediaItemId,
				status: result.grabbed ? 'grabbed' : result.errorKind === 'error' ? 'error' : 'no_results',
				releasesFound: result.releasesFound ?? 0,
				releaseGrabbed: result.release,
				isUpgrade: true,
				errorMessage: result.error,
				executedAt
			})
			.run();
	}

	logger.info({ ...summary, albums: wanted.length }, '[MusicUpgradeSearch] album search completed');
	return summary;
}
