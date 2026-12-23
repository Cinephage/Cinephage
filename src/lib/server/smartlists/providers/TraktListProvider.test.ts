import { afterEach, describe, expect, it, vi } from 'vitest';

const getTraktApp = vi.hoisted(() => vi.fn());
vi.mock('#lib/server/db/index.js', () => ({ db: {} }));
vi.mock('#lib/server/trakt/TraktClient.js', async (importOriginal) => ({
	...(await importOriginal<typeof import('#lib/server/trakt/TraktClient.js')>()),
	getTraktApp
}));

const { traktListPath, TraktListProvider } = await import('./TraktListProvider.js');

afterEach(() => vi.unstubAllGlobals());

describe('traktListPath', () => {
	it.each([
		['https://trakt.tv/users/jane/lists/best-of', '/users/jane/lists/best-of/items'],
		['https://app.trakt.tv/users/jane/lists/best-of?sort=rank', '/users/jane/lists/best-of/items'],
		['trakt.tv/users/jane/watchlist', '/users/jane/watchlist'],
		['https://trakt.tv/lists/1234', '/lists/1234/items'],
		['jane/best-of', '/users/jane/lists/best-of/items'],
		['jane/watchlist', '/users/jane/watchlist'],
		[' 1234 ', '/lists/1234/items'],
		['https://www.imdb.com/list/ls060044601/', null],
		['../users/settings', null],
		['jane', null],
		['', null]
	])('%s -> %s', (input, expected) => expect(traktListPath(input)).toBe(expected));
});

describe('TraktListProvider', () => {
	const provider = new TraktListProvider();
	const list = { listId: 'jane/best-of' };

	it('keeps movies and shows apart, whose TMDB ids overlap', async () => {
		getTraktApp.mockResolvedValue({ clientId: 'id', clientSecret: null });
		vi.stubGlobal('fetch', async () =>
			Response.json([
				{ type: 'movie', movie: { title: 'Fargo', year: 1996, ids: { trakt: 1, tmdb: 275 } } },
				{ type: 'show', show: { title: 'Fargo', year: 2014, ids: { trakt: 2, tmdb: 60622 } } }
			])
		);
		const all = await provider.fetchItems(list, '');
		expect(all.items.map(({ mediaType, tmdbId }) => [mediaType, tmdbId])).toEqual([
			['movie', 275],
			['tv', 60622]
		]);
		expect((await provider.fetchItems(list, 'tv')).items).toHaveLength(1);
	});

	it('says what is missing', async () => {
		getTraktApp.mockResolvedValue(null);
		expect((await provider.fetchItems(list, '')).error).toContain('not set up');
		getTraktApp.mockResolvedValue({ clientId: 'id', clientSecret: null });
		vi.stubGlobal('fetch', async () => new Response('', { status: 404 }));
		expect((await provider.fetchItems(list, '')).error).toContain('no public list');
	});
});
