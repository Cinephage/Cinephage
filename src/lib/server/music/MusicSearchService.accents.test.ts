import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as schema from '#lib/server/db/schema.js';
import {
	clearTestDb,
	createTestDb,
	destroyTestDb,
	type TestDatabase
} from '../../../test/db-helper.js';
import type { MusicQualityProfile } from './parse-release.js';

/**
 * Releases often write a name with special letters in other ways. The search has
 * to keep such a release, and what it took before it still has to take.
 */
const testDb: TestDatabase = createTestDb();

const search = vi.hoisted(() => vi.fn());
const grabAlbum = vi.hoisted(() => vi.fn());

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	},
	get sqlite() {
		return testDb.sqlite;
	}
}));
vi.mock('#lib/server/indexers/IndexerManager.js', () => ({
	getIndexerManager: async () => ({ search })
}));
vi.mock('#lib/server/blocklist/BlocklistService.js', () => ({
	blocklistService: {
		getBlockedIdentifiers: async () => ({ blockedHashes: new Set(), blockedTitles: new Set() })
	}
}));
vi.mock('#lib/server/downloadClients/DownloadClientManager.js', () => ({
	getDownloadClientManager: () => ({ getClientForProtocol: async () => null })
}));
vi.mock('./MusicGrabService.js', () => ({ musicGrabService: { grabAlbum } }));
vi.mock('./MusicProfileService.js', () => ({
	musicProfileService: {
		resolveForAlbum: () => PROFILE,
		resolveForArtist: () => PROFILE
	}
}));

const { albumRelevance, musicSearchService, trackRelevance } =
	await import('./MusicSearchService.js');
const { autoSearchAlbum } = await import('./MusicAutoSearch.js');

const PROFILE: MusicQualityProfile = {
	id: 'any',
	name: 'Any',
	allowFallback: true,
	formatScores: {},
	tiers: [
		{ label: 'FLAC', formats: ['flac'] },
		{ label: 'MP3', formats: ['mp3'] }
	]
};

let rows = 0;

/** A stored album with one track, by an artist of its own unless one is given. */
function addAlbum(artistName: string, title: string, artistId?: string) {
	const id = `album-${++rows}`;
	if (!artistId) {
		artistId = `artist-${rows}`;
		testDb.db.insert(schema.artists).values({ id: artistId, name: artistName }).run();
	}
	testDb.db
		.insert(schema.mediaItems)
		.values({ id: `mi-${rows}`, kind: 'album', title })
		.run();
	testDb.db
		.insert(schema.albums)
		.values({ id, mediaItemId: `mi-${rows}`, artistId, title })
		.run();
	testDb.db
		.insert(schema.tracks)
		.values({ id: `track-${rows}`, albumId: id, title })
		.run();
	return { id, title, artistName, artistId, trackId: `track-${rows}` };
}

function answer(title: string) {
	search.mockResolvedValue({
		releases: [{ title, guid: title, protocol: 'usenet', categories: [3000] }],
		indexerResults: [],
		searchTimeMs: 0
	});
}

beforeEach(() => {
	clearTestDb(testDb);
	search.mockReset();
	grabAlbum.mockReset();
	grabAlbum.mockResolvedValue({ title: 'grabbed', size: 1 });
});

afterAll(() => destroyTestDb(testDb));

describe('automatic search for a name with special letters or symbols', () => {
	it.each([
		['Zoé Quillmoor', 'Café Lanterne', 'Zoé Quillmoor - Café Lanterne 2020 MP3'],
		['Zoé Quillmoor', 'Café Lanterne', 'Zoe.Quillmoor-Cafe.Lanterne-2020-MP3'],
		['Bärquill', 'Götterlaterne', 'Baerquill-Goetterlaterne-2020-MP3'],
		['Example Artist', 'Glass Harbour™', 'Example.Artist-Glass.Harbour-2020-MP3'],
		['Example Artist', 'Glass Harbour Nights', 'Example Artist - Glass Harbour™ Nights 2020 FLAC'],
		['Example Artist', '№ Five Harbour', 'Example.Artist-Five.Harbour-2020-MP3'],
		['Example Artist', 'Harbour²', 'Example.Artist-Harbour-2020-FLAC'],
		['Example Artist', '9½ Harbours', 'Example.Artist-9.Harbours-2020-MP3'],
		['Qöx', 'Night Harbour', 'Qoex-Night.Harbour-2020-MP3'],
		['Vörg', 'Night Harbour', 'Voerg-Night.Harbour-2020-MP3'],
		['Åqe', 'Night Harbour', 'Aaqe-Night.Harbour-2020-MP3'],
		[
			'Example Artist',
			'Lieder für die ganze Nachbarschaft',
			'Example.Artist-Lieder.fuer.die.ganze.Nachbarschaft-2020-FLAC'
		],
		['Example Artist', 'Café Lanterne', 'Example Artist - Caf? Lanterne MP3'],
		['Example Artist', 'Café Lanterne', 'Example Artist - Caf Lanterne MP3'],
		['Example Artist', 'Café Lanterne', 'Example Artist - CafÃ© Lanterne MP3']
	])('of %s, "%s", takes %s', async (artist, title, release) => {
		const album = addAlbum(artist, title);
		answer(release);

		expect((await autoSearchAlbum(album)).grabbed).toBe(true);
	});
});

describe('relevance with special letters', () => {
	it.each([
		['Zoé - Café Lanterne', 'Café Lanterne'],
		['Zoe - Cafe Lanterne', 'Café Lanterne'],
		['Zoé - Café Lanterne', 'Cafe Lanterne'],
		['Zoe - Goetterlaterne', 'Götterlaterne'],
		['Zoe - Gotterlaterne', 'Götterlaterne'],
		['Zoe - Glass Harbour', 'Glass Harbour']
	])('finds the album in "%s" for %s', (release, album) => {
		expect(albumRelevance(release, album)).toBe(1);
		expect(trackRelevance(release, album, 'Unrelated')).toBe(1);
		expect(trackRelevance(release, 'Unrelated', album)).toBe(0.9);
	});

	it('stays low for another album', () => {
		expect(albumRelevance('Zoe - Harbour', 'Götterlaterne')).toBeLessThan(0.5);
		expect(trackRelevance('Zoe - Harbour', 'Götterlaterne', 'Été')).toBeLessThan(0.5);
	});

	it.each(['First\nLight', 'First\0Light'])(
		'keeps the track title %j apart from the album name',
		(track) => {
			const release = 'Example Artist - Glass Harbour';

			expect(trackRelevance(release, track, 'Glass Harbour')).toBe(0.9);
		}
	);

	it('reads a track title and an album name that hold a NUL whole', () => {
		const release = 'Example Artist - First Light';

		expect(trackRelevance(release, 'First\0Light', 'Unrelated')).toBe(1);
		expect(trackRelevance(release, 'Unrelated', 'First\0Light')).toBe(0.9);
		// Half of either name is not the name.
		expect(trackRelevance('Example Artist - First', 'First\0Light', 'Unrelated')).toBeLessThan(0.5);
		expect(trackRelevance('Example Artist - First', 'Unrelated', 'First\0Light')).toBeLessThan(0.5);
	});
});

// Another spelling is one more reading: each still leaves out the words in a
// script the other name lacks, and takes two Han characters for a name.
describe('relevance of names in other scripts', () => {
	it.each(['残夢 Zanmu', '青空'])('finds %s as the single and as the album', (name) => {
		const release = `Example Artist - ${name === '青空' ? name : 'Zanmu'} FLAC`;

		expect(albumRelevance(release, name)).toBe(1);
		expect(trackRelevance(release, name, 'Unrelated')).toBe(1);
		expect(trackRelevance(release, 'Unrelated', name)).toBe(0.9);
	});

	it('scores a near title the same with a word of another script around it', () => {
		const near = 'Example Artist - Glass Harbor';
		const marked = `${near} Издание`;

		expect(albumRelevance(marked, 'Glass Harbour')).toBe(albumRelevance(near, 'Glass Harbour'));
		expect(trackRelevance(marked, 'Glass Harbour', 'Unrelated')).toBe(
			trackRelevance(near, 'Glass Harbour', 'Unrelated')
		);
	});

	it('finds the album of a track across a word of another script', () => {
		const release = 'Example Artist - Glass Издание Harbour';

		expect(trackRelevance(release, 'Unrelated', 'Glass Harbour')).toBe(0.9);
	});
});

describe('lists for a name with special letters', () => {
	it('lists a single of the song in the track search', async () => {
		const album = addAlbum('Example Artist', 'Été');
		answer('Example.Artist-Ete-WEB-MP3');

		const result = await musicSearchService.searchForTrack(album.trackId);

		expect(result.candidates.map((candidate) => candidate.relevance)).toEqual([1]);
	});

	it('files a release under its album in the artist search', async () => {
		const album = addAlbum('Example Artist', 'Café Lanterne');
		answer('Example.Artist-Cafe.Lanterne-2020-MP3');

		const result = await musicSearchService.searchForArtist(album.artistId);

		expect(result.candidates.map((candidate) => candidate.albumId)).toEqual([album.id]);
	});

	it('leaves a release under the album it names as written', async () => {
		const first = addAlbum('Example Artist', 'Été');
		const second = addAlbum('Example Artist', 'Complete Works', first.artistId);
		answer('Example.Artist-Complete.Works-2015-FLAC');

		const result = await musicSearchService.searchForArtist(first.artistId);

		expect(result.candidates.map((candidate) => candidate.albumId)).toEqual([second.id]);
	});
});

describe("another artist's version of an album with special letters", () => {
	const cover = (second: string) => `Cobalt Trio-${second}-WEB-MP3-2022-GRP`;

	it.each([
		['Zoë Lanterne', 'Café', cover('Café Zoë Lanterne')],
		['Zoë Lanterne', 'Café', cover('Café Zoë Lanterne').normalize('NFD')],
		['Zoë Lanterne', 'Café', cover('Cafe Zoe Lanterne')],
		['Søren Quillmoor', 'Søndag', cover('Sondag Soren Quillmoor')],
		['Søren Quillmoor', 'Søndag', cover('Soendag Soeren Quillmoor')],
		['Søren Quillmoor', 'Søndag', cover('Sondag Soeren Quillmoor')],
		['Bärquill', 'Für Laternen', cover('Fuer Laternen Baerquill')]
	])('of %s, "%s", is told apart: %s', async (artist, title, release) => {
		const album = addAlbum(artist, title);
		answer(release);

		expect((await autoSearchAlbum(album)).grabbed).toBe(false);
		const result = await musicSearchService.searchForAlbum(album.id);
		expect(result.candidates.map((candidate) => candidate.anotherArtist)).toEqual(['Cobalt Trio']);
	});

	// A release that names title and artist as before is judged as before: no
	// other spelling makes a foreign name in front pass as the artist.
	it.each([
		['Vörn', 'Voe Cobalt', 'Voe Cobalt-Glass Harbour Vörn-WEB-MP3-2022-GRP'],
		['Vör', 'Voerbel Band', 'Voerbel Band-Glass Harbour Vör-WEB-MP3-2022-GRP'],
		['Märqa Quill', 'Mae Quorrin', 'Mae Quorrin-Glass Harbour Märqa Quill-WEB-MP3-2022-GRP'],
		['Süqe Quill', 'Sue Quorrin', 'Sue Quorrin-Glass Harbour Suqe Quill-WEB-MP3-2022-GRP'],
		['Vörn', 'Cobalt Trio', 'Cobalt Trio-Glass Harbour Vorn-WEB-MP3-2022-Voern']
	])('of %s is still told apart from %s', async (artist, front, release) => {
		const album = addAlbum(artist, 'Glass Harbour');
		answer(release);

		expect((await autoSearchAlbum(album)).grabbed).toBe(false);
		const result = await musicSearchService.searchForAlbum(album.id);
		expect(result.candidates.map((candidate) => candidate.anotherArtist)).toEqual([front]);
	});

	it.each([
		[
			'the name in front shares a word with the artist',
			'Ørqa Quillmoor',
			'Orqa Trio-Glass Harbour Orqa Quillmoor-WEB-MP3-2022-GRP'
		],
		[
			'the name in front shares a word in the two-letter spelling',
			'Süqe Quill',
			'Sueqe Trio-Glass Harbour Sueqe Quill-WEB-MP3-2022-GRP'
		],
		[
			'the artist is named again',
			'Zoë Lanterne',
			'Cobalt Trio-Glass Harbour Zoe Lanterne-Zoë Lanterne-WEB-MP3-2022'
		],
		[
			'the artist is named again in the two-letter spelling',
			'Süqe Quill',
			'Cobalt Trio-Glass Harbour Sueqe Quill-Sueqe Quill-WEB-MP3-2022'
		]
	])('is not claimed when %s', async (_case, artist, release) => {
		const album = addAlbum(artist, 'Glass Harbour');
		answer(release);

		expect((await autoSearchAlbum(album)).grabbed).toBe(true);
	});
});
