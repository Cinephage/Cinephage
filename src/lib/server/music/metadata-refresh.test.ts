import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	createTestDb,
	destroyTestDb,
	clearTestDb,
	type TestDatabase
} from '../../../test/db-helper.js';

const testDb: TestDatabase = createTestDb();

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	},
	get sqlite() {
		return testDb.sqlite;
	}
}));

const { refreshAlbumMetadata } = await import('./metadata-refresh.js');
const { musicAlbumService } = await import('./MusicAlbumService.js');
const { deezer } = await import('#lib/server/catalog/deezerApi.js');

beforeEach(() => {
	clearTestDb(testDb);
	vi.restoreAllMocks();
});

afterAll(() => destroyTestDb(testDb));

describe('refreshAlbumMetadata', () => {
	it('re-reads an album with no MusicBrainz id from Deezer, keeping its track rows', async () => {
		const { albumId } = musicAlbumService.addCatalogAlbum({
			album: { sourceId: '7', title: 'Love scars' },
			artist: { name: 'Tyler' },
			tracks: [{ title: 'One', trackNumber: 1, discNumber: 1, duration: 100 }],
			libraryId: null,
			rootFolderId: null
		} as unknown as Parameters<typeof musicAlbumService.addCatalogAlbum>[0]);
		const before = musicAlbumService.getAlbum(albumId)!.tracks[0].id;
		vi.spyOn(deezer, 'album').mockResolvedValue({
			id: 7,
			title: 'Love Scars',
			release_date: '2026-02-01',
			artist: { name: 'Tyler' }
		});
		vi.spyOn(deezer, 'albumTracks').mockResolvedValue([
			{ id: 1, title: 'One (Remastered)', duration: 101, track_position: 1 },
			{ id: 2, title: 'Two', duration: 90, track_position: 2 }
		] as Awaited<ReturnType<typeof deezer.albumTracks>>);

		const album = await refreshAlbumMetadata(albumId);

		expect(album.title).toBe('Love Scars');
		expect(album.tracks.map((track) => track.title)).toEqual(['One (Remastered)', 'Two']);
		expect(album.tracks[0].id).toBe(before);
	});
});
