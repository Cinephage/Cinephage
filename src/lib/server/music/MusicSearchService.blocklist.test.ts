/**
 * A download the client gives up on must not be offered again for its album:
 * the monitor writes the blocklist entry, the album search and the grab check
 * read it.
 */

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { createTestDb, destroyTestDb, clearTestDb } from '../../../test/db-helper';
import {
	albums,
	artists,
	downloadClients,
	downloadQueue,
	mediaItems
} from '#lib/server/db/schema.js';
import type { DownloadInfo } from '#lib/server/downloadClients/core/interfaces.js';

const testDb = createTestDb();

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	},
	get sqlite() {
		return testDb.sqlite;
	},
	initializeDatabase: vi.fn().mockResolvedValue(undefined)
}));

const RELEASE = 'The Paper Lanterns - Glass Harbour FLAC';

vi.mock('#lib/server/indexers/IndexerManager.js', () => ({
	getIndexerManager: async () => ({
		search: async () => ({
			releases: [{ title: RELEASE, protocol: 'usenet', size: 400_000_000, categories: [3040] }],
			indexerResults: [],
			searchTimeMs: 0
		})
	})
}));

const { getDownloadMonitor } =
	await import('#lib/server/downloadClients/monitoring/DownloadMonitorService.js');
const { blocklistService } = await import('#lib/server/blocklist/BlocklistService.js');
const { musicSearchService } = await import('./MusicSearchService.js');

async function offeredTitles(albumId: string): Promise<string[]> {
	const { candidates } = await musicSearchService.searchForAlbum(albumId);
	return candidates.map((candidate) => candidate.title);
}

beforeEach(() => {
	clearTestDb(testDb);
	testDb.db.insert(artists).values({ id: 'artist-1', name: 'The Paper Lanterns' }).run();
	for (const n of [1, 2]) {
		testDb.db
			.insert(mediaItems)
			.values({ id: `item-${n}`, kind: 'album', title: 'Glass Harbour' })
			.run();
		testDb.db
			.insert(albums)
			.values({
				id: `album-${n}`,
				mediaItemId: `item-${n}`,
				artistId: 'artist-1',
				title: 'Glass Harbour'
			})
			.run();
	}
	testDb.db
		.insert(downloadClients)
		.values({
			id: 'client-1',
			name: 'sab',
			implementation: 'sabnzbd',
			host: 'localhost',
			port: 8080
		})
		.run();
});

afterAll(() => destroyTestDb(testDb));

describe('album search after a failed album download', () => {
	it('no longer offers the release for that album, but still for another', async () => {
		testDb.db
			.insert(downloadQueue)
			.values({
				id: 'queue-1',
				downloadClientId: 'client-1',
				downloadId: 'nzo-1',
				title: RELEASE,
				protocol: 'usenet',
				status: 'downloading',
				mediaItemId: 'item-1',
				addedAt: new Date().toISOString()
			})
			.run();
		expect(await offeredTitles('album-1')).toEqual([RELEASE]);

		const row = testDb.db.select().from(downloadQueue).where(eq(downloadQueue.id, 'queue-1')).get();
		const download = {
			hash: 'nzo-1',
			name: RELEASE,
			status: 'error',
			progress: 0,
			size: 400_000_000,
			errorMessage: 'Aborted, cannot be completed'
		} as DownloadInfo;
		// @ts-expect-error - exercising the private update method directly
		await getDownloadMonitor().updateQueueItem(row, download, { id: 'client-1' });

		expect(await offeredTitles('album-1')).toEqual([]);
		expect(await offeredTitles('album-2')).toEqual([RELEASE]);
		// The grab asks this before it hands the release to a client.
		expect(
			(await blocklistService.isBlocklisted({ title: RELEASE }, { albumId: 'album-1' })).blocked
		).toBe(true);
	});
});
