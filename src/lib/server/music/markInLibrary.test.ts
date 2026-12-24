import { describe, expect, it, vi } from 'vitest';
import type { StoredAlbum } from './album-identity.js';

const stored: StoredAlbum = {
	id: 'a1',
	mbid: 'rg-1',
	deezerId: null,
	barcode: '4988006788367',
	title: 'Red (Taylor’s version)',
	artist: 'Taylor Swift',
	primaryType: 'Album',
	hasFile: false
};

vi.mock('./album-identity.js', async (importOriginal) => ({
	...(await importOriginal<typeof import('./album-identity.js')>()),
	storedAlbums: () => [stored]
}));

const { markMusicRowsInLibrary } = await import('./markInLibrary.js');

const mark = (row: Record<string, unknown>) =>
	(markMusicRowsInLibrary([row]) as Array<{ inLibrary?: boolean }>)[0].inLibrary;

describe('markMusicRowsInLibrary', () => {
	it('marks a Deezer row by barcode, or by artist and title', () => {
		expect(mark({ musicKind: 'album', deezerAlbumId: 1, barcode: '04988006788367' })).toBe(true);
		expect(
			mark({ musicKind: 'album', title: "Red (Taylor's Version)", subtitle: 'Taylor Swift' })
		).toBe(true);
	});

	it('leaves other albums, artists and same-named songs unmarked', () => {
		expect(mark({ musicKind: 'album', title: 'Red', subtitle: 'Taylor Swift' })).toBeUndefined();
		expect(mark({ musicKind: 'artist', mbid: 'rg-1' })).toBeUndefined();
		expect(
			mark({ musicKind: 'song', title: "Red (Taylor's Version)", subtitle: 'Taylor Swift' })
		).toBeUndefined();
	});
});
