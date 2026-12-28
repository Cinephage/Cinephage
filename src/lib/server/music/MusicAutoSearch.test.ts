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

describe('autoSearchAlbum for a short accented artist name', () => {
	// Every piece of the name as written is shorter than a word to look for.
	const album = { id: 'album-2', title: 'Rúna', artistName: 'Nyöra' };

	it('leaves another act with the plain album name and takes the named artist', async () => {
		searchForAlbum.mockResolvedValue({
			candidates: [candidate('Other Ensemble - Runa FLAC'), candidate('Nyöra - Rúna MP3')]
		});

		await autoSearchAlbum(album);

		expect(grabAlbum.mock.calls.map((call) => call[1])).toEqual([
			expect.objectContaining({ candidate: candidate('Nyöra - Rúna MP3') })
		]);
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

	it.each([
		['Nyöra', 'Glass Harbour', 'Glass Harbour FLAC'],
		['Nyöra', 'Rúna', 'Other Ensemble - Rúna'],
		['The Paper Lanterns', 'Rúna', 'The Others - Rúna']
	])(
		'keeps taking for %s and the album %s the release "%s", as written',
		(artist, album, release) => {
			expect(releaseMatchesAlbum(album, release, artist)).toBe(true);
		}
	);

	it.each([
		['Nyöra', 'Nyora - Runa'],
		['Nyöra', 'Nyoera - Runa'],
		['Paper Lanterns', 'Paper Lanterns - Runa'],
		['The Paper Lanterns', 'Paper Lanterns - Runa'],
		['Salt and Cedar', 'Salt & Cedar - Runa'],
		['Zyë', 'Zye - Runa'],
		// Every letter of the name is one with an accent.
		['Éöü', 'Eou - Runa']
	])('takes another spelling of the album when %s is named whole: "%s"', (artist, release) => {
		expect(releaseMatchesAlbum('Rúna', release, artist)).toBe(true);
	});

	it.each([
		['Nyöra', 'Other Ensemble - Runa'],
		['Nyöra', 'Ny.ra - Runa'],
		['Paper Lanterns', 'Paper Tigers - Runa'],
		['The Paper Lanterns', 'The Others - Runa'],
		['Salt and Cedar', 'Salt and Others - Runa'],
		// Nothing is left of the name without "the".
		['The The', 'The The - Runa'],
		// A name of one or two letters is a common word somewhere in a release.
		['Bo', 'Bo - Runa'],
		['Tø', 'To - Runa'],
		['Éé', 'Ee - Runa'],
		// A syllable is one letter, though Unicode can take it apart into several.
		['Q 별', 'Q 별 - Runa'],
		['Dé', 'Autre Ensemble - Runa de Mer'],
		['The Wé', 'Other Ensemble - Runa We Are'],
		['Nyöra', 'Bonfire - Runa'],
		['Zo', 'Zoë - Runa'],
		['É', 'É - Runa'],
		['Éé', 'Other Ensemble - Runa'],
		['Берег', 'Other Ensemble - Runa']
	])('refuses another spelling of the album for %s: "%s"', (artist, release) => {
		expect(releaseMatchesAlbum('Rúna', release, artist)).toBe(false);
	});

	it.each([
		['Vélmar', 'Vélmar', 'Other Ensemble - Velmar'],
		['Vérin', 'Glass Vérin', 'Other Ensemble - Glass Verin']
	])('does not read the album %2$s as naming the artist %1$s: "%3$s"', (artist, album, release) => {
		expect(releaseMatchesAlbum(album, release, artist)).toBe(false);
	});

	it.each([
		['Vélmar', 'Vélmar', 'Velmar - Velmar'],
		['Vérin', 'Glass Vérin', 'Verin - Glass Verin']
	])(
		'takes %3$s for %1$s, which names the artist apart from the album',
		(artist, album, release) => {
			expect(releaseMatchesAlbum(album, release, artist)).toBe(true);
		}
	);

	it.each([
		['Rúna Vol. 1', 'Nyora - Runa Vol. 3'],
		['Rúna 2', 'Nyora - Runa 3'],
		['Rúna 2000', 'Nyora - Runa 1999']
	])('asks another spelling for every number of %s: "%s"', (album, release) => {
		expect(releaseMatchesAlbum(album, release, 'Nyöra')).toBe(false);
		expect(releaseMatchesAlbum(album, `Nyora - ${album.replace('ú', 'u')}`, 'Nyöra')).toBe(true);
	});

	it.each([
		['Götterlaterne Nachtwache 夢', 'Gotterlaterne Nachtwache 雨', 'Gotterlaterne Nachtwache'],
		['Rúna 해', 'Runa 달', 'Runa']
	])('asks another spelling for the one-character word of %s', (album, otherRecord, without) => {
		const plain = album.replace('ö', 'o').replace('ú', 'u');

		expect(releaseMatchesAlbum(album, `Nyora - ${otherRecord} FLAC`, 'Nyöra')).toBe(false);
		expect(releaseMatchesAlbum(album, `Nyora - ${without} FLAC`, 'Nyöra')).toBe(false);
		expect(releaseMatchesAlbum(album, `Nyora - ${plain} FLAC`, 'Nyöra')).toBe(true);
	});

	it('asks the check as written for no single letter of the album', () => {
		expect(releaseMatchesAlbum('A Harbour', 'Lanterns - Harbour', 'Paper Lanterns')).toBe(true);
	});

	it.each([
		['Берег', 'Rúna', 'Берег - Runa'],
		['青い海', 'Rúna', '青い海 - Runa'],
		['Bärquill', 'Тихий Берег', 'Baerquill - Тихий Берег'],
		['Bärquill', 'Край света', 'Baerquill - Краи света'],
		['Bärquill', 'Тихий Берег 2', 'Baerquill - Тихий Берег 2']
	])('gives %s and the album %s no other spelling: "%s"', (artist, album, release) => {
		// Without Latin letters or digits there is only the check as written.
		expect(releaseMatchesAlbum(album, release, artist)).toBe(false);
	});

	// One word of the artist's name is enough as written, wherever it stands, and
	// a name whose pieces are all short is not asked for.
	it.each([
		['Берег', 'Тихий Берег', 'Другой Ансамбль - Тихий Берег'],
		['Nyöra', 'Тихий Берег', 'Nyora - Тихий Берег'],
		['Nyöra', 'Край света', 'Nyora - Краи света'],
		['Nyöra', 'Тихий Берег 2', 'Nyora - Тихий Берег 2'],
		['Берег XY', 'Runa', 'Other Ensemble - Runa']
	])('takes for %s the album %s as written: "%s"', (artist, album, release) => {
		expect(releaseMatchesAlbum(album, release, artist)).toBe(true);
	});

	it('asks every word of a title or name that mixes scripts', () => {
		const album = 'Тихий Берег Live';

		expect(releaseMatchesAlbum(album, `Baerquill - ${album}`, 'Bärquill')).toBe(true);
		expect(releaseMatchesAlbum(album, 'Baerquill - Live', 'Bärquill')).toBe(false);
		// Split at its vowel signs the name would be found in two separate letters.
		expect(releaseMatchesAlbum('Rúna', 'क मत Band - Runa', 'कीमत Band')).toBe(false);
		expect(releaseMatchesAlbum('Rúna', 'कीमत Band - Runa', 'कीमत Band')).toBe(true);
	});

	it('takes another spelling of an album named by a number', () => {
		expect(releaseMatchesAlbum('25', 'Baerquill - 25', 'Bärquill')).toBe(true);
	});

	it('asks another spelling for the album words the check as written asks for', () => {
		expect(releaseMatchesAlbum('A Rúna', 'Nyora - Runa', 'Nyöra')).toBe(true);
		expect(releaseMatchesAlbum('Rúna Søl', 'Nyora - Runa', 'Nyöra')).toBe(false);
		// No word is left of this album to look for.
		expect(releaseMatchesAlbum('É', 'Nyora - E', 'Nyöra')).toBe(false);
	});

	it('matches an album title in a non-Latin script', () => {
		expect(releaseMatchesAlbum('Тихий Берег', 'Example Artist - Тихий Берег')).toBe(true);
	});
});
