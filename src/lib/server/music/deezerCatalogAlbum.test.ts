import { describe, expect, it } from 'vitest';
import { catalogAlbum } from './deezerCatalogAlbum.js';
import type { DeezerApi, DeezerAlbum, DeezerTrack } from '#lib/server/catalog/deezerApi.js';

function fakeApi(album: DeezerAlbum | null, tracks: DeezerTrack[]): DeezerApi {
	return {
		search: async () => [],
		albumTracks: async () => tracks,
		album: async () => album,
		artist: async () => null,
		artistAlbums: async () => [],
		artistTop: async () => [],
		artistRelated: async () => [],
		chart: async () => ({}),
		chartAlbums: async () => ({ rows: [], total: 0 }),
		genres: async () => []
	};
}

describe('catalogAlbum', () => {
	it('maps the Deezer album and tracklist into the catalog-add shape', async () => {
		const api = fakeApi(
			{
				id: 6575789,
				title: 'Random Access Memories',
				release_date: '2013-05-17',
				record_type: 'album',
				upc: '886443927087',
				artist: { id: 27, name: 'Daft Punk' }
			},
			[
				{
					id: 1,
					title: 'Give Life Back to Music',
					artist: { name: 'Daft Punk' },
					duration: 276,
					track_position: 1,
					disk_number: 1
				}
			]
		);

		const result = await catalogAlbum('6575789', api);

		expect(result.album).toMatchObject({
			sourceId: '6575789',
			title: 'Random Access Memories',
			year: 2013,
			primaryType: 'Album',
			barcode: '886443927087'
		});
		expect(result.artist).toEqual({ name: 'Daft Punk' });
		expect(result.tracks).toEqual([
			{ title: 'Give Life Back to Music', duration: 276, discNumber: 1, trackNumber: 1 }
		]);
	});

	it('maps the catalog record type and compilation spelling MusicBrainz uses', async () => {
		const api = fakeApi(
			{ id: 1, title: 'A', release_date: '2020-01-01', record_type: 'ep', artist: { name: 'X' } },
			[{ id: 1, title: 'T', artist: { name: 'X' } }]
		);

		const result = await catalogAlbum('1', api);

		expect(result.album.primaryType).toBe('EP');
	});

	it('throws when the catalog no longer has the album', async () => {
		const api = fakeApi(null, []);

		await expect(catalogAlbum('404', api)).rejects.toThrow(/no longer has album/);
	});

	it('throws when the album has no artist credit', async () => {
		const api = fakeApi({ id: 1, title: 'A', artist: undefined }, [{ id: 1, title: 'T' }]);

		await expect(catalogAlbum('1', api)).rejects.toThrow(/no artist/);
	});

	it('throws when the catalog returns no tracks', async () => {
		const api = fakeApi({ id: 1, title: 'A', artist: { name: 'X' } }, []);

		await expect(catalogAlbum('1', api)).rejects.toThrow(/no tracks/);
	});
});
