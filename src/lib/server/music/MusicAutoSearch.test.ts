import { beforeEach, describe, expect, it, vi } from 'vitest';

const searchForAlbum = vi.hoisted(() => vi.fn());
const grabAlbum = vi.hoisted(() => vi.fn());
const recordRejected = vi.hoisted(() => vi.fn());

vi.mock('./MusicSearchService.js', () => ({ musicSearchService: { searchForAlbum } }));
vi.mock('./MusicGrabService.js', () => ({ musicGrabService: { grabAlbum } }));
vi.mock('./music-reports.js', () => ({ recordRejectedMusicReleases: recordRejected }));

vi.mock('#lib/server/db/index.js', () => ({ db: {} }));

const { autoSearchAlbum, searchAddedAlbums } = await import('./MusicAutoSearch.js');

const ALBUM = { id: 'album-1', title: 'Discovery', artistName: 'Daft Punk' };

function candidate(title: string) {
	return { title, guid: `guid-${title}`, accepted: true, protocol: 'torrent' };
}

beforeEach(() => {
	searchForAlbum.mockReset();
	grabAlbum.mockReset();
	recordRejected.mockReset();
	grabAlbum.mockResolvedValue({ title: 'grabbed', size: 1 });
});

describe('autoSearchAlbum looking for an upgrade', () => {
	it('takes the best release above the rung the album is on, and never asks Soulseek', async () => {
		searchForAlbum.mockResolvedValue({
			candidates: [
				{ ...candidate('Daft Punk - Discovery stream'), protocol: 'streaming', tierIndex: 0 },
				{ ...candidate('Daft Punk - Discovery FLAC'), tierIndex: 1 },
				{ ...candidate('Daft Punk - Discovery MP3 320'), tierIndex: 2 }
			]
		});

		expect((await autoSearchAlbum(ALBUM, { betterThanTier: 2 })).grabbed).toBe(true);
		expect(grabAlbum.mock.calls[0][1].candidate.title).toBe('Daft Punk - Discovery FLAC');

		expect(await autoSearchAlbum(ALBUM, { betterThanTier: 1 })).toMatchObject({
			grabbed: false,
			errorKind: 'no-results'
		});
		expect(grabAlbum).toHaveBeenCalledTimes(1);
		expect(searchForAlbum).not.toHaveBeenCalledWith(
			ALBUM.id,
			expect.objectContaining({ soulseek: true })
		);
	});
});

describe('searchAddedAlbums', () => {
	it('searches each added album and grabs the release that carries its title', async () => {
		searchForAlbum
			.mockResolvedValueOnce({ candidates: [candidate('Daft Punk - Discovery FLAC')] })
			.mockResolvedValueOnce({ candidates: [candidate('Daft Punk - Homework FLAC')] });

		await searchAddedAlbums([
			{ ...ALBUM },
			{ id: 'album-2', title: 'Homework', artistName: 'Daft Punk' }
		]);

		expect(searchForAlbum).toHaveBeenCalledTimes(2);
		expect(grabAlbum).toHaveBeenCalledTimes(2);
	});

	it('keeps going when one album fails', async () => {
		searchForAlbum
			.mockRejectedValueOnce(new Error('indexer down'))
			.mockResolvedValueOnce({ candidates: [candidate('Daft Punk - Homework FLAC')] });

		await searchAddedAlbums([
			{ ...ALBUM },
			{ id: 'album-2', title: 'Homework', artistName: 'Daft Punk' }
		]);

		expect(searchForAlbum).toHaveBeenCalledTimes(2);
		expect(grabAlbum).toHaveBeenCalledTimes(1);
	});

	it('refuses a release whose title does not carry the album, the same guard automation uses', async () => {
		searchForAlbum.mockResolvedValueOnce({ candidates: [candidate('Daft Punk - Homework FLAC')] });

		await searchAddedAlbums([{ ...ALBUM }]);

		expect(grabAlbum).not.toHaveBeenCalled();
	});

	it('reports the releases of this album it turned down when nothing is left to grab', async () => {
		const rejected = { ...candidate('Daft Punk - Discovery MP3'), accepted: false };
		searchForAlbum
			.mockResolvedValueOnce({ candidates: [rejected] })
			.mockResolvedValueOnce({ candidates: [] });

		await searchAddedAlbums([{ ...ALBUM }]);

		expect(recordRejected).toHaveBeenCalledWith('album-1', [rejected]);
	});
});
