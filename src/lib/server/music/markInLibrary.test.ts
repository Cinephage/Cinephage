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

vi.mock('#lib/server/requests/music-request-match.js', () => ({
	requestedAlbums: () => [
		{ ...stored, id: 'r1', mbid: 'rg-2', barcode: null, title: 'Lover', status: 'pending' }
	]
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

	it('marks a requested album by id or name, including from one of its songs', () => {
		const requested = (row: Record<string, unknown>) =>
			(markMusicRowsInLibrary([row]) as Array<{ requested?: boolean }>)[0].requested;
		const subtitle = 'Taylor Swift';
		expect(requested({ musicKind: 'album', mbid: 'rg-2' })).toBe(true);
		expect(requested({ musicKind: 'album', title: 'Lover', subtitle })).toBe(true);
		expect(
			requested({ musicKind: 'song', title: 'Cruel Summer', album_title: 'Lover', subtitle })
		).toBe(true);
		expect(requested({ musicKind: 'album', title: 'Folklore', subtitle })).toBeUndefined();
	});
});
