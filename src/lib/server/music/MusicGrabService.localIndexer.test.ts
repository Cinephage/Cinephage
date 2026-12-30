/** The download client fetches the NZB of an album itself, also from an indexer on the local network. */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createTestDb, destroyTestDb } from '../../../test/db-helper.js';
import { albums, artists, downloadClients, mediaItems } from '#lib/server/db/schema.js';

const testDb = createTestDb();
const addDownload = vi.fn(async () => 'nzo');

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	},
	get sqlite() {
		return testDb.sqlite;
	},
	initializeDatabase: vi.fn().mockResolvedValue(undefined)
}));
vi.mock('#lib/server/downloadClients/DownloadClientManager.js', () => ({
	getDownloadClientManager: () => ({
		getClientForProtocol: async () => ({
			client: { id: 'client-1', name: 'SABnzbd', categoryMap: { music: 'music' } },
			instance: { addDownload }
		})
	})
}));
vi.mock('#lib/server/indexers/IndexerManager.js', () => ({
	getIndexerManager: async () => ({
		getIndexerInstance: async (id: string) => ({
			getTrustedDownloadOrigin: (url: string) =>
				id === 'hydra' && url.startsWith('http://hydra:5076/') ? 'http://hydra:5076' : undefined
		})
	})
}));

const { musicGrabService } = await import('./MusicGrabService.js');

beforeAll(() => {
	testDb.db.insert(mediaItems).values({ id: 'item-1', kind: 'album', title: 'Example' }).run();
	testDb.db.insert(artists).values({ id: 'artist-1', name: 'Example Artist' }).run();
	testDb.db
		.insert(albums)
		.values({ id: 'album-1', mediaItemId: 'item-1', artistId: 'artist-1', title: 'Example Album' })
		.run();
	testDb.db
		.insert(downloadClients)
		.values({
			id: 'client-1',
			name: 'SABnzbd',
			implementation: 'sabnzbd',
			host: 'localhost',
			port: 8080
		})
		.run();
});
afterAll(() => destroyTestDb(testDb));

describe('album grab through usenet', () => {
	it('tells the client that the link belongs to a configured indexer', async () => {
		await musicGrabService.grabAlbum('album-1', {
			candidate: {
				title: 'Example Artist - Example Album FLAC',
				protocol: 'usenet',
				downloadUrl: 'http://hydra:5076/get/1',
				indexerId: 'hydra',
				categories: [3040]
			} as never
		});

		expect(addDownload).toHaveBeenCalledWith(
			expect.objectContaining({
				downloadUrl: 'http://hydra:5076/get/1',
				trustedDownloadOrigin: 'http://hydra:5076'
			})
		);
	});
});
