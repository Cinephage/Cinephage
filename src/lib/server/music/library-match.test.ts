import { describe, it, expect, vi } from 'vitest';
import * as schema from '#lib/server/db/schema.js';
import { createTestDb, type TestDatabase } from '../../../test/db-helper.js';

const testDb: TestDatabase = createTestDb();

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	},
	get sqlite() {
		return testDb.sqlite;
	}
}));

const searchMusic = vi.fn(async (query: string) => {
	if (query.includes('Red Flag')) {
		return [
			{
				id: 'deezer-album-99',
				title: 'Red Flag',
				subtitle: 'Billy Talent',
				imageUrl: 'https://example.test/red-flag.jpg',
				year: 2006,
				mbid: null,
				musicKind: 'album' as const,
				albumTitle: 'Red Flag',
				deezerId: 99,
				deezerAlbumId: 99,
				albumCount: null,
				popularity: null,
				barcode: null
			}
		];
	}
	if (query.includes('The Encore')) {
		return [
			{
				id: 'deezer-album-123',
				title: 'The Life of a Showgirl: The Encore',
				subtitle: 'Taylor Swift',
				imageUrl: 'https://example.test/encore.jpg',
				// Deezer's search endpoint never carries a release date -
				// `searchCatalogAlbum` must backfill it via `deezer.album()`.
				year: null,
				mbid: null,
				musicKind: 'album' as const,
				albumTitle: 'The Life of a Showgirl: The Encore',
				deezerId: 123,
				deezerAlbumId: 123,
				albumCount: null,
				popularity: null,
				barcode: null
			}
		];
	}
	return [];
});

const albumDetail = vi.fn(async (id: string) => {
	if (id === '123') return { release_date: '2026-09-24' };
	return null;
});

vi.mock('#lib/server/catalog/deezerSearch.js', async () => {
	const actual = await vi.importActual<typeof import('#lib/server/catalog/deezerSearch.js')>(
		'#lib/server/catalog/deezerSearch.js'
	);
	return {
		...actual,
		searchMusic
	};
});

vi.mock('#lib/server/catalog/deezerApi.js', async () => {
	const actual = await vi.importActual<typeof import('#lib/server/catalog/deezerApi.js')>(
		'#lib/server/catalog/deezerApi.js'
	);
	return {
		...actual,
		deezer: { ...actual.deezer, album: albumDetail }
	};
});

function seedArtistAndAlbum() {
	testDb.db.insert(schema.mediaItems).values({ id: 'mi-red', kind: 'album', title: 'Red' }).run();
	testDb.db.insert(schema.artists).values({ id: 'artist-taylor', name: 'Taylor Swift' }).run();
	testDb.db
		.insert(schema.albums)
		.values({
			id: 'album-red',
			mediaItemId: 'mi-red',
			artistId: 'artist-taylor',
			title: 'Red',
			year: 2012,
			trackCount: 16
		})
		.run();
}

function seedArtistOnly() {
	testDb.db
		.insert(schema.artists)
		.values({ id: 'artist-billy-talent', name: 'Billy Talent' })
		.run();
}

const { buildMusicMatches } = await import('./library-match.js');

describe('buildMusicMatches', () => {
	it('returns an in-library album match with artist name, year, and cover art', async () => {
		seedArtistAndAlbum();

		const matches = await buildMusicMatches('Taylor Swift', 'Red');

		expect(matches).toHaveLength(1);
		expect(matches[0]).toMatchObject({
			musicId: { kind: 'album', id: 'album-red' },
			title: 'Red',
			artistName: 'Taylor Swift',
			year: 2012,
			trackCount: 16,
			inLibrary: true,
			confidence: 1
		});
	});

	it('falls back to a Deezer catalog match when nothing in the library matches', async () => {
		const matches = await buildMusicMatches(null, 'Red Flag');

		expect(matches).toHaveLength(1);
		expect(matches[0]).toMatchObject({
			musicId: { kind: 'newAlbum', deezerAlbumId: '99', artistName: 'Billy Talent' },
			title: 'Red Flag',
			artistName: 'Billy Talent',
			year: 2006,
			coverUrl: 'https://example.test/red-flag.jpg',
			inLibrary: false
		});
	});

	it('prefers a real catalog album match over a bare in-library artist-only match, and drops the artist row entirely', async () => {
		// Nothing in the library accounts for "Red Flag" by album title, but the
		// library does know the artist "Billy Talent". A real album candidate
		// was found (via Deezer), so the artist-only match is just noise next
		// to it - it must neither out-rank the album match nor appear at all.
		seedArtistOnly();

		const matches = await buildMusicMatches('Billy Talent', 'Red Flag');

		expect(matches[0]).toMatchObject({
			musicId: { kind: 'newAlbum', deezerAlbumId: '99' }
		});
		expect(matches.some((m) => m.musicId?.kind === 'artist')).toBe(false);
	});

	it('returns nothing for an empty album name', async () => {
		expect(await buildMusicMatches(null, null)).toEqual([]);
	});

	it('backfills year from a Deezer album lookup when the search row has none', async () => {
		const matches = await buildMusicMatches('Taylor Swift', 'The Encore');

		expect(matches).toHaveLength(1);
		expect(albumDetail).toHaveBeenCalledWith('123');
		expect(matches[0]).toMatchObject({
			musicId: { kind: 'newAlbum', deezerAlbumId: '123' },
			year: 2026
		});
	});

	it('does not call the Deezer album lookup when the search row already has a year', async () => {
		albumDetail.mockClear();
		await buildMusicMatches(null, 'Red Flag');
		expect(albumDetail).not.toHaveBeenCalled();
	});
});
