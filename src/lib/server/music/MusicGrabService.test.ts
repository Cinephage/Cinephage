import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestDb, destroyTestDb, type TestDatabase } from '../../../test/db-helper.js';
import { albums, artists, downloadClients, mediaItems } from '#lib/server/db/schema.js';
import type { MusicReleaseCandidate } from './MusicSearchService.js';

const testDb: TestDatabase = createTestDb();

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	},
	get sqlite() {
		return testDb.sqlite;
	},
	initializeDatabase: vi.fn().mockResolvedValue(undefined)
}));

const addToQueue = vi.hoisted(() => vi.fn());
vi.mock('#lib/server/downloadClients/monitoring/index.js', () => ({
	downloadMonitor: { addToQueue }
}));
vi.mock('#lib/server/downloads/DownloadResolutionService.js', () => ({
	getDownloadResolutionService: () => ({
		resolve: async () => ({ success: true, magnetUrl: 'magnet:?xt=urn:btih:abc' })
	})
}));
vi.mock('./MusicSearchService.js', () => ({ musicSearchService: {} }));
vi.mock('#lib/server/notifications/core/app-events.js', () => ({
	publishGrab: vi.fn(),
	publishHealthIssue: vi.fn()
}));

const { getDownloadClientManager } =
	await import('#lib/server/downloadClients/DownloadClientManager.js');
const { musicGrabService } = await import('./MusicGrabService.js');

const addDownload = vi.fn();

afterAll(() => destroyTestDb(testDb));

beforeEach(() => {
	testDb.db.delete(downloadClients).run();
	testDb.db.delete(albums).run();
	testDb.db.delete(artists).run();
	testDb.db.delete(mediaItems).run();

	testDb.db.insert(artists).values({ id: 'artist-1', name: 'Artist', mbid: 'mbid-1' }).run();
	testDb.db.insert(mediaItems).values({ id: 'item-1', kind: 'album', title: 'Album' }).run();
	testDb.db
		.insert(albums)
		.values({ id: 'album-1', mediaItemId: 'item-1', artistId: 'artist-1', title: 'Album' })
		.run();

	addDownload.mockReset().mockResolvedValue('download-1');
	addToQueue.mockReset().mockResolvedValue({ id: 'queue-1' });
	vi.spyOn(getDownloadClientManager(), 'getClientInstance').mockResolvedValue({
		addDownload
	} as never);
});

describe('MusicGrabService download client category', () => {
	it.each([
		['usenet', 'sabnzbd'],
		['torrent', 'qbittorrent']
	] as const)('hands the music category to the %s client', async (protocol, implementation) => {
		await getDownloadClientManager().createClient({
			name: 'Client',
			implementation,
			host: 'localhost',
			port: 8080,
			musicCategory: 'tunes'
		});

		await musicGrabService.grabAlbum('album-1', {
			candidate: {
				title: 'Artist - Album FLAC',
				protocol,
				downloadUrl: 'https://indexer.example/release'
			} as MusicReleaseCandidate
		});

		expect(addDownload).toHaveBeenCalledWith(expect.objectContaining({ category: 'tunes' }));
	});
});
