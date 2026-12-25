import { describe, expect, it } from 'vitest';
import { musicLanding, musicGenreOptions } from './musicLanding.js';
import type { DeezerApi, DeezerAlbum, DeezerChart } from './deezerApi.js';

const album = (id: number, extra: Partial<DeezerAlbum> = {}): DeezerAlbum => ({
	id,
	title: `Album ${id}`,
	artist: { name: 'Artist' },
	release_date: '2010-01-01',
	record_type: 'album',
	...extra
});

function fakeApi(albums: DeezerAlbum[]): DeezerApi {
	const chart: DeezerChart = {
		albums: { data: albums },
		artists: { data: [] },
		tracks: { data: [] }
	};
	return {
		search: async () => [],
		albumTracks: async () => [],
		album: async () => null,
		artist: async () => null,
		artistAlbums: async () => [],
		artistTop: async () => [],
		artistRelated: async () => [],
		chart: async () => chart,
		chartAlbums: async () => ({ rows: [], total: 0 }),
		genres: async () => [
			{
				id: 1,
				name: 'Pop',
				picture_big: 'https://x/pop-big.jpg',
				picture_medium: 'https://x/pop-med.jpg'
			}
		]
	};
}

describe('musicLanding record type filter', () => {
	it('keeps only albums matching the requested record types, before the shelf slice', async () => {
		const api = fakeApi([
			album(1, { record_type: 'album' }),
			album(2, { record_type: 'single' }),
			album(3, { record_type: 'ep' })
		]);

		const landing = await musicLanding([], api, { recordTypes: ['single', 'ep'] });

		const topAlbums = landing!.shelves.find((s) => s.id === 'topAlbums')!;
		expect(topAlbums.rows.map((r) => r.deezerId)).toEqual([2, 3]);
	});

	it('applies the record-type filter before the 24-row slice', async () => {
		const albums = Array.from({ length: 30 }, (_, i) =>
			album(i + 1, { record_type: i % 2 === 0 ? 'album' : 'single' })
		);
		const api = fakeApi(albums);

		const landing = await musicLanding([], api, { recordTypes: ['single'] });

		const topAlbums = landing!.shelves.find((s) => s.id === 'topAlbums')!;
		expect(topAlbums.rows.every((r) => r.deezerId! % 2 === 0)).toBe(true);
		expect(topAlbums.rows).toHaveLength(15);
	});

	it('returns every album when no record type is requested', async () => {
		const api = fakeApi([album(1), album(2)]);
		const landing = await musicLanding([], api);
		const topAlbums = landing!.shelves.find((s) => s.id === 'topAlbums')!;
		expect(topAlbums.rows).toHaveLength(2);
	});
});

describe('musicGenreOptions', () => {
	it('lists the chart genres by id and name', async () => {
		const api = fakeApi([]);
		const genres = await musicGenreOptions(api);
		expect(genres).toEqual([{ id: 1, name: 'Pop' }]);
	});
});
