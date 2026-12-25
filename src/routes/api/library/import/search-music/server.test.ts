import { describe, it, expect, vi } from 'vitest';
import * as schema from '#lib/server/db/schema.js';
import { createTestDb, type TestDatabase } from '../../../../../test/db-helper.js';
import { callHandler } from '../../../../../test/api-helper.js';

const testDb: TestDatabase = createTestDb();

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	},
	get sqlite() {
		return testDb.sqlite;
	}
}));

vi.mock('#lib/server/auth/authorization.js', () => ({
	requireAdmin: vi.fn().mockReturnValue(null)
}));

const searchMusic = vi.fn(async (query: string) => {
	if (!query.includes('Life')) return [];
	return [
		{
			id: 'deezer-album-77',
			title: 'Life for Rent',
			subtitle: 'Dido',
			imageUrl: 'https://example.test/life-for-rent.jpg',
			year: 2003,
			mbid: null,
			musicKind: 'album' as const,
			albumTitle: 'Life for Rent',
			deezerId: 77,
			deezerAlbumId: 77,
			albumCount: null,
			popularity: null,
			barcode: null
		}
	];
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

const { GET } = await import('./+server.js');

describe('GET /api/library/import/search-music', () => {
	it('returns a validation error for an empty query', async () => {
		const { status, data } = await callHandler<{ success: boolean }>(GET, 'GET', undefined, {
			url: 'http://localhost/api/library/import/search-music?query='
		});

		expect(status).toBe(400);
		expect(data.success).toBe(false);
	});

	it('returns an in-library match for a known album, deezer-shaped and MatchResult-ready', async () => {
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

		const { status, data } = await callHandler<{ success: boolean; results: unknown[] }>(
			GET,
			'GET',
			undefined,
			{ url: 'http://localhost/api/library/import/search-music?query=Red' }
		);

		expect(status).toBe(200);
		expect(data.success).toBe(true);
		expect(data.results).toContainEqual(
			expect.objectContaining({
				musicId: { kind: 'album', id: 'album-red' },
				title: 'Red',
				artistName: 'Taylor Swift',
				inLibrary: true
			})
		);
	});

	it('surfaces both a Deezer catalog album hit and an unrelated in-library artist hit for an ambiguous query', async () => {
		// Neither "Life for Rent" by Dido is in the library, but a library
		// artist literally named "Life" is - this only passes if the two
		// interpretations (query-as-album, query-as-artist) run independently
		// and both contribute to the merged result.
		testDb.db.insert(schema.artists).values({ id: 'artist-life', name: 'Life' }).run();

		const { status, data } = await callHandler<{ success: boolean; results: unknown[] }>(
			GET,
			'GET',
			undefined,
			{ url: 'http://localhost/api/library/import/search-music?query=Life' }
		);

		expect(status).toBe(200);
		expect(data.results).toContainEqual(
			expect.objectContaining({
				musicId: expect.objectContaining({ kind: 'newAlbum', deezerAlbumId: '77' }),
				artistName: 'Dido'
			})
		);
		expect(data.results).toContainEqual(
			expect.objectContaining({
				musicId: { kind: 'artist', id: 'artist-life' },
				title: 'Life'
			})
		);
	});
});
