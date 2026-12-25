import { describe, expect, it, vi, beforeEach, afterAll } from 'vitest';
import type { DeezerAlbum, DeezerArtist } from '#lib/server/catalog/deezerApi.js';
import {
	createTestDb,
	destroyTestDb,
	clearTestDb,
	type TestDatabase
} from '../../../test/db-helper.js';

const testDb: TestDatabase = createTestDb();

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	},
	get sqlite() {
		return testDb.sqlite;
	}
}));

const deezerArtistAlbums = vi.fn<(id: number | string, limit?: number) => Promise<DeezerAlbum[]>>();
vi.mock('#lib/server/catalog/deezerApi.js', async (importOriginal) => {
	const actual = await importOriginal<typeof import('#lib/server/catalog/deezerApi.js')>();
	return {
		...actual,
		deezer: {
			...actual.deezer,
			artist: vi.fn<(id: number | string) => Promise<DeezerArtist | null>>(),
			artistAlbums: deezerArtistAlbums,
			artistRelated: vi.fn().mockResolvedValue([]),
			genres: vi.fn().mockResolvedValue([]),
			search: vi.fn<(kind: string, query: string, limit: number) => Promise<unknown[]>>()
		}
	};
});

const {
	albumPageHref,
	artistPageHref,
	deezerPrimaryType,
	mapDeezerAlbum,
	loadArtistPage,
	findDeezerAlbumId,
	fetchDeezerSimilarArtists
} = await import('./detail.js');
const { deezer } = await import('#lib/server/catalog/deezerApi.js');
const { musicAlbumService } = await import('./MusicAlbumService.js');
const { musicBrainz } = await import('./musicbrainz.js');

const album: DeezerAlbum = {
	id: 6575789,
	title: 'Random Access Memories',
	upc: '886443927087',
	label: 'Columbia',
	release_date: '2013-05-17',
	record_type: 'album',
	nb_tracks: 2,
	duration: 540,
	cover_big: 'https://x/ram-500.jpg',
	artist: { id: 27, name: 'Daft Punk' },
	contributors: [
		{ id: 27, name: 'Daft Punk', role: 'Main' },
		{ id: 99, name: 'Pharrell Williams', role: 'Featured' }
	],
	tracks: {
		data: [
			{
				id: 1,
				title: 'Give Life Back to Music',
				artist: { name: 'Daft Punk' },
				duration: 276,
				track_position: 1,
				disk_number: 1
			},
			{
				id: 2,
				title: 'Get Lucky',
				artist: { name: 'Daft Punk' },
				duration: 264,
				track_position: 8
			}
		]
	}
};

beforeEach(() => clearTestDb(testDb));
afterAll(() => destroyTestDb(testDb));

describe('music detail pages', () => {
	it('maps a Deezer album onto the album page shape', () => {
		const page = mapDeezerAlbum(album, null);

		expect(page.provider).toBe('deezer');
		expect(page.group).toMatchObject({
			mbid: null,
			deezerId: 6575789,
			title: 'Random Access Memories',
			primaryType: 'Album',
			year: 2013,
			artist: { mbid: null, deezerId: 27, name: 'Daft Punk' }
		});
		expect(page.release?.labelName).toBe('Columbia');
		expect(page.release?.barcode).toBe('886443927087');
		expect(page.release?.trackCount).toBe(2);
		expect(page.release?.tracks.map((track) => track.title)).toEqual([
			'Give Life Back to Music',
			'Get Lucky'
		]);
		// The album artist is not a featured credit.
		expect(page.featured).toEqual(['Pharrell Williams']);
		expect(page.artworkUrl).toBe('https://x/ram-500.jpg');
		expect(page.libraryAlbumId).toBeNull();
	});

	it('falls back to the summed track runtime when the album omits one', () => {
		const page = mapDeezerAlbum({ ...album, duration: undefined }, 'album-1');
		expect(page.release?.duration).toBe(540);
		expect(page.libraryAlbumId).toBe('album-1');
	});

	it('reads Deezer record types into the MusicBrainz vocabulary the cards use', () => {
		expect(deezerPrimaryType({ id: 1, title: 'x', record_type: 'album' })).toBe('Album');
		expect(deezerPrimaryType({ id: 1, title: 'x', record_type: 'single' })).toBe('Single');
		expect(deezerPrimaryType({ id: 1, title: 'x', record_type: 'ep' })).toBe('EP');
		expect(deezerPrimaryType({ id: 1, title: 'x', record_type: 'compile' })).toBe('Compilation');
	});

	it('links a row to the page its provider can answer', () => {
		expect(albumPageHref({ mbid: 'mbid-1' })).toBe('/discover/music/mbid-1');
		expect(albumPageHref({ mbid: null, deezerId: 42 })).toBe('/discover/music/deezer-album-42');
		expect(albumPageHref({})).toBeNull();
		expect(artistPageHref({ mbid: 'mbid-1' })).toBe('/discover/music/artist/mbid-1');
		expect(artistPageHref({ mbid: null, deezerId: 42 })).toBe(
			'/discover/music/artist/deezer-artist-42'
		);
		expect(artistPageHref({})).toBeNull();
	});

	it('marks a Deezer discography album in library by barcode, when its title has drifted', async () => {
		musicAlbumService.addAlbum({
			releaseGroup: {
				mbid: 'rg-1989-tv',
				title: "1989 (Taylor's Version)",
				primaryType: 'Album',
				secondaryTypes: [],
				firstReleaseDate: '2023-10-27',
				year: 2023,
				artist: { mbid: 'artist-taylor-swift', name: 'Taylor Swift', sortName: 'Swift, Taylor' }
			},
			release: {
				mbid: 'rel-1989-tv',
				title: "1989 (Taylor's Version)",
				status: 'Official',
				country: 'US',
				barcode: '602458396768',
				mediaCount: 1,
				trackCount: 1,
				duration: 200,
				tracks: [
					{
						recordingMbid: 'rec-1',
						title: 'Welcome to New York (Taylor’s Version)',
						artistCredit: 'Taylor Swift',
						discNumber: 1,
						trackNumber: 1,
						position: 1,
						duration: 200
					}
				]
			}
		});

		vi.mocked(deezer.artist).mockResolvedValue({ id: 1, name: 'Taylor Swift', nb_album: 1 });
		deezerArtistAlbums.mockResolvedValue([
			{
				id: 999,
				title: '1989 (Taylor’s Version)',
				upc: '0602458396768',
				record_type: 'album'
			}
		]);

		const page = await loadArtistPage('deezer-artist-1');

		expect(page.releaseGroups).toHaveLength(1);
		expect(page.releaseGroups[0].inLibrary).toBe(true);
	});

	it('never lends an album to the single that shares its title', async () => {
		vi.mocked(deezer.search).mockResolvedValue([
			{ id: 7, title: 'Red', record_type: 'album', artist: { name: 'Taylor Swift' } }
		]);

		await expect(findDeezerAlbumId('Taylor Swift', 'Red', 'Single')).resolves.toBeNull();
		await expect(findDeezerAlbumId('Taylor Swift', 'Red', 'Album')).resolves.toBe(7);
	});

	it('reads every MusicBrainz release group, not only the first hundred', async () => {
		const group = (index: number) => ({
			mbid: `rg-${index}`,
			title: `Release ${index}`,
			primaryType: 'Single',
			secondaryTypes: [],
			firstReleaseDate: null,
			year: null,
			artist: { mbid: 'x', name: 'Prolific' }
		});
		vi.spyOn(musicBrainz, 'getArtist').mockResolvedValue({
			mbid: 'x',
			name: 'Prolific'
		} as Awaited<ReturnType<typeof musicBrainz.getArtist>>);
		const browse = vi
			.spyOn(musicBrainz, 'getArtistReleaseGroups')
			.mockImplementation(async (_mbid, _artist, options) => ({
				releaseGroups: [group(options?.offset ?? 0)],
				total: 150
			}));
		vi.mocked(deezer.search).mockResolvedValue([]);

		const page = await loadArtistPage('5b11f4ce-a62d-471e-81fc-a69a8278c7da');

		expect(browse).toHaveBeenCalledTimes(2);
		expect(page.releaseGroups).toHaveLength(2);
	});

	it('finds similar artists by name, with no album to anchor the search on', async () => {
		vi.mocked(deezer.search).mockResolvedValue([
			{ id: 42, name: 'Taylor Swift' } satisfies Partial<DeezerArtist> as DeezerArtist
		]);
		const related = vi.mocked(deezer.artistRelated);
		related.mockResolvedValueOnce([
			{ id: 7, name: 'Sabrina Carpenter', picture_big: 'https://x/sc.jpg' }
		]);

		const similar = await fetchDeezerSimilarArtists('Taylor Swift');

		expect(deezer.search).toHaveBeenCalledWith('artist', 'Taylor Swift', 5);
		expect(related).toHaveBeenCalledWith(42, 5);
		expect(similar).toEqual([
			{ deezerId: 7, name: 'Sabrina Carpenter', imageUrl: 'https://x/sc.jpg' }
		]);
	});
});
