/**
 * The blocklist entry of a failed album download has to name the album: the
 * album search and the grab check only read entries of their own album. Covers
 * each monitor path that blocklists a queue item.
 */

import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { createTestDb, destroyTestDb, clearTestDb } from '../../../../test/db-helper';
import {
	albums,
	artists,
	blocklist,
	downloadClients,
	downloadQueue,
	mediaItems,
	movies
} from '#lib/server/db/schema.js';
import type { DownloadInfo } from '../core/interfaces';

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

vi.mock('#lib/server/settings/blocked-extensions.js', () => ({
	resolveBlockedExtensionsForQueueItem: vi.fn().mockResolvedValue([])
}));

vi.mock('#lib/server/library/searchOnAdd/index.js', () => ({ searchOnAdd: {} }));

vi.mock('../DownloadClientManager', () => ({
	getDownloadClientManager: () => ({
		getClientInstance: vi.fn().mockResolvedValue({
			removeDownload: vi.fn().mockResolvedValue(undefined),
			getFiles: vi.fn().mockResolvedValue([{ index: 0, name: 'setup.exe', size: 100 }])
		})
	})
}));

const { getDownloadMonitor } = await import('./DownloadMonitorService');

const CLIENT_ID = randomUUID();
const TITLE = 'The.Paper.Lanterns.Glass.Harbour.FLAC';

async function insertQueueRow(
	overrides: Partial<typeof downloadQueue.$inferInsert> = {}
): Promise<typeof downloadQueue.$inferSelect> {
	const id = randomUUID();
	await testDb.db.insert(downloadQueue).values({
		id,
		downloadClientId: CLIENT_ID,
		downloadId: `hash-${id}`,
		infoHash: `info-${id}`,
		title: TITLE,
		protocol: 'torrent',
		status: 'downloading',
		mediaItemId: 'item-1',
		addedAt: new Date().toISOString(),
		...overrides
	});
	const [row] = await testDb.db.select().from(downloadQueue).where(eq(downloadQueue.id, id));
	return row;
}

async function reportClientError(row: typeof downloadQueue.$inferSelect) {
	const download = {
		hash: row.infoHash,
		name: row.title,
		status: 'error',
		progress: 0,
		size: 1_000_000,
		errorMessage: 'Aborted'
	} as DownloadInfo;
	// @ts-expect-error - exercising the private update method directly
	await getDownloadMonitor().updateQueueItem(row, download, { id: CLIENT_ID });
}

function blocklistEntries() {
	return testDb.db.select().from(blocklist).where(eq(blocklist.title, TITLE)).all();
}

afterAll(() => {
	destroyTestDb(testDb);
});

beforeEach(() => {
	clearTestDb(testDb);
	testDb.db
		.insert(downloadClients)
		.values({
			id: CLIENT_ID,
			name: 'qbit',
			implementation: 'qbittorrent',
			host: 'localhost',
			port: 8080
		})
		.run();
	testDb.db
		.insert(mediaItems)
		.values({ id: 'item-1', kind: 'album', title: 'Glass Harbour' })
		.run();
	testDb.db.insert(artists).values({ id: 'artist-1', name: 'The Paper Lanterns' }).run();
	testDb.db
		.insert(albums)
		.values({ id: 'album-1', mediaItemId: 'item-1', artistId: 'artist-1', title: 'Glass Harbour' })
		.run();
});

describe('blocklist entries of failed album downloads', () => {
	it('names the album when the client reports a failure', async () => {
		const row = await insertQueueRow({ protocol: 'usenet' });

		await reportClientError(row);

		expect(blocklistEntries()).toMatchObject([
			{ albumId: 'album-1', movieId: null, seriesId: null, reason: 'download_failed' }
		]);
	});

	it('names the album when a stalled download is removed', async () => {
		const row = await insertQueueRow({
			status: 'stalled',
			progress: '0',
			stalledSince: new Date(Date.now() - 30 * 24 * 60 * 60_000).toISOString()
		});

		// @ts-expect-error - exercising the private handler directly
		await getDownloadMonitor().handleStalledDownloads();

		expect(blocklistEntries()).toMatchObject([
			{ albumId: 'album-1', reason: 'download_failed', sourceTitle: row.title }
		]);
	});

	it('names the album when a blocked file extension removes the download', async () => {
		await insertQueueRow();

		// @ts-expect-error - exercising the private handler directly
		await getDownloadMonitor().handleBlockedExtensionDownloads();

		expect(blocklistEntries()).toMatchObject([{ albumId: 'album-1', reason: 'blocked_extension' }]);
	});

	it('names no album on the entry of a failed movie download', async () => {
		const movieId = randomUUID();
		testDb.db
			.insert(movies)
			.values({ id: movieId, tmdbId: 100, title: 'Some Movie', path: '/movies/some' })
			.run();
		const row = await insertQueueRow({ mediaItemId: null, movieId });

		await reportClientError(row);

		expect(blocklistEntries()).toMatchObject([{ albumId: null, movieId }]);
	});
});
