import { describe, expect, it, vi } from 'vitest';
import type { MusicRowLike } from './markInLibrary.js';

const libraryAlbumPresence = vi.fn();

vi.mock('./MusicAlbumService.js', () => ({
	musicAlbumService: { libraryAlbumPresence }
}));

const { markMusicRowsInLibrary } = await import('./markInLibrary.js');

type TestRow = MusicRowLike & { id: string; inLibrary?: boolean };

describe('markMusicRowsInLibrary', () => {
	it('marks a row by barcode when it carries neither an mbid nor a matching Deezer id', () => {
		libraryAlbumPresence.mockReturnValue({
			mbids: new Set(),
			deezerIds: new Set(),
			barcodes: new Set(['4988006788367'])
		});

		const rows: TestRow[] = [
			{
				id: 'deezer-album-1',
				musicKind: 'album',
				mbid: null,
				deezerAlbumId: 1,
				barcode: '04988006788367'
			}
		];

		const result = markMusicRowsInLibrary(rows);

		expect(libraryAlbumPresence).toHaveBeenCalledWith([], ['1'], ['4988006788367']);
		expect(result[0].inLibrary).toBe(true);
	});

	it('leaves a row unmarked when none of mbid, Deezer id or barcode match', () => {
		libraryAlbumPresence.mockReturnValue({
			mbids: new Set(),
			deezerIds: new Set(),
			barcodes: new Set()
		});

		const rows: TestRow[] = [
			{ id: 'deezer-album-2', musicKind: 'album', mbid: null, deezerAlbumId: 2, barcode: null }
		];

		const result = markMusicRowsInLibrary(rows);

		expect(result[0].inLibrary).toBeUndefined();
	});

	it('passes artist rows through unmarked, never asking for presence on their account', () => {
		const rows = [{ id: 'deezer-artist-1', musicKind: 'artist', mbid: null, deezerId: 1 }];

		const result = markMusicRowsInLibrary(rows);

		// An artist row has no deezerAlbumId/barcode of its own to check, and no
		// mbid here either, so there is nothing to ask the library about at all.
		expect(libraryAlbumPresence).not.toHaveBeenCalled();
		expect(result).toEqual(rows);
	});

	it('skips the query entirely when every row already has nothing to check', () => {
		libraryAlbumPresence.mockClear();
		const result = markMusicRowsInLibrary([{ id: 'x', musicKind: 'album' }]);
		expect(libraryAlbumPresence).not.toHaveBeenCalled();
		expect(result).toEqual([{ id: 'x', musicKind: 'album' }]);
	});
});
