import { beforeEach, describe, expect, it, vi } from 'vitest';

const searchForAlbum = vi.hoisted(() => vi.fn());
const grabAlbum = vi.hoisted(() => vi.fn());
const recordRejected = vi.hoisted(() => vi.fn());

vi.mock('./MusicSearchService.js', () => ({ musicSearchService: { searchForAlbum } }));
vi.mock('./MusicGrabService.js', () => ({ musicGrabService: { grabAlbum } }));
vi.mock('./music-reports.js', () => ({ recordRejectedMusicReleases: recordRejected }));

vi.mock('#lib/server/db/index.js', () => ({ db: {} }));

const { autoSearchAlbum, releaseMatchesAlbum, searchAddedAlbums } =
	await import('./MusicAutoSearch.js');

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

describe('releaseMatchesAlbum with special letters', () => {
	it.each([
		['the accented release', 'Café Lanterne', 'Zoé Quillmoor - Café Lanterne 2020'],
		['the unaccented spelling', 'Café Lanterne', 'Zoe.Quillmoor-Cafe.Lanterne-2020'],
		['a decomposed release', 'Café Lanterne', 'Zoé Quillmoor - Café Lanterne'.normalize('NFD')],
		['an accented release of a plain name', 'Cafe Lanterne', 'Zoé Quillmoor - Café Lanterne'],
		['the two-letter spelling', 'Götterlaterne', 'Zoe.Quillmoor-Goetterlaterne-2020'],
		['the unaccented umlaut', 'Götterlaterne', 'Zoe.Quillmoor-Gotterlaterne-2020'],
		['a question mark for a letter', 'Café Lanterne', 'Zoe Quillmoor - Caf? Lanterne'],
		['a missing letter', 'Café Lanterne', 'Zoe Quillmoor - Caf Lanterne'],
		['a wrongly decoded letter', 'Café Lanterne', 'Zoe Quillmoor - CafÃ© Lanterne']
	])('takes %s', (_case, album, release) => {
		expect(releaseMatchesAlbum(album, release, 'Zoé Quillmoor')).toBe(true);
	});

	it.each([
		['Bärquill', 'Baerquill'],
		['Bärquill', 'Barquill'],
		['Barquill', 'Bärquill'],
		['Åquill', 'Aaquill'],
		['Mørquill', 'Moerquill'],
		['Mørquill', 'Morquill'],
		['Jüquill', 'Juequill']
	])('matches the artist %s written %s', (artist, written) => {
		expect(releaseMatchesAlbum('Glass Harbour', `${written} - Glass Harbour`, artist)).toBe(true);
	});

	it.each([
		['Søndag', 'Sondag'],
		['Łąka', 'Laka'],
		['Đurđevak', 'Durdevak'],
		['Straße', 'STRASSE'],
		['STRAẞE', 'Strasse'],
		['Færge', 'Faerge'],
		['Sœur', 'Soeur'],
		['Þoka', 'Thoka'],
		['Veður', 'Vedur'],
		['Kapı', 'Kapi'],
		['Ħajja', 'Hajja']
	])('matches %s with the spelling %s in either direction', (special, plain) => {
		expect(releaseMatchesAlbum(special, `Example Artist - ${plain}`, 'Example Artist')).toBe(true);
		expect(releaseMatchesAlbum(plain, `Example Artist - ${special}`, 'Example Artist')).toBe(true);
	});

	it.each([
		['another word', 'Café Lanterne', 'Zoe Quillmoor - Cafeteria Lanterne'],
		['another artist', 'Café Lanterne', 'Example Artist - Cafe Lanterne'],
		['another album', 'Götterlaterne', 'Zoe Quillmoor - Gitterlaterne']
	])('still refuses %s', (_case, album, release) => {
		expect(releaseMatchesAlbum(album, release, 'Zoé Quillmoor')).toBe(false);
	});

	it('leaves names without special letters as they were', () => {
		const release = 'The Paper Lanterns - Glass Harbour 2020 FLAC';
		expect(releaseMatchesAlbum('Glass Harbour', release, 'The Paper Lanterns')).toBe(true);
		expect(releaseMatchesAlbum('Glass Harbor', release, 'The Paper Lanterns')).toBe(false);
		expect(releaseMatchesAlbum('Glass Harbour', release, 'Example Artist')).toBe(false);
	});

	it('does not check a short accented artist name, as before', () => {
		expect(releaseMatchesAlbum('Glass Harbour', 'Example Artist - Glass Harbour', 'Zyë')).toBe(
			true
		);
	});

	it('does not match an album title in a non-Latin script', () => {
		expect(releaseMatchesAlbum('Тихий Берег', 'Example Artist - Тихий Берег')).toBe(false);
	});
});
