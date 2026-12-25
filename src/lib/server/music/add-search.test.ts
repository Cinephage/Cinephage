import { beforeEach, describe, expect, it, vi } from 'vitest';

const artistAlbums = vi.fn();

vi.mock('#lib/server/catalog/deezerApi.js', () => ({ deezer: { artistAlbums } }));
vi.mock('./musicbrainz.js', () => ({ musicBrainz: {} }));
vi.mock('./album-identity.js', () => ({
	identityKey: (value: string) => value.toLowerCase(),
	findStoredArtist: vi.fn(),
	matchStoredAlbum: vi.fn(),
	storedAlbums: vi.fn()
}));

const { deezerDiscography } = await import('./add-search.js');

describe('deezerDiscography', () => {
	beforeEach(() => {
		artistAlbums.mockResolvedValue([
			{ id: 1, title: 'Discovery', record_type: 'album' },
			{ id: 2, title: 'discovery', record_type: 'album' },
			{ id: 3, title: 'Alive', record_type: 'ep' },
			{ id: 4, title: 'One More Time', record_type: 'single' },
			{ id: 5, title: 'Best Of', record_type: 'compile' }
		]);
	});

	it('takes studio albums only, once each', async () => {
		expect(await deezerDiscography(27, 'albums')).toEqual(['1']);
	});

	it('widens to EPs and singles, never compilations', async () => {
		expect(await deezerDiscography(27, 'albumsEps')).toEqual(['1', '3']);
		expect(await deezerDiscography(27, 'all')).toEqual(['1', '3', '4']);
	});
});
