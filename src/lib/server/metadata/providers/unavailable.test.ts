import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AniListProvider } from './anilist.js';
import { MalProvider } from './mal.js';

const fetchMock = vi.fn();

describe.each([
	['AniList', () => new AniListProvider(true), { data: { Page: { media: [] } } }],
	['MyAnimeList', () => new MalProvider(true), { data: [] }]
])('a search on %s', (_name, create, nothing) => {
	beforeEach(() => {
		vi.stubGlobal('fetch', fetchMock);
	});
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it('finds nothing when the site knows nothing', async () => {
		fetchMock.mockResolvedValue(Response.json(nothing));
		expect(await create().searchTitle('Monster House', 'anime')).toEqual([]);
	});

	it.each([
		['cannot be reached', () => Promise.reject(new TypeError('fetch failed')), 600_000],
		['is out of order', async () => new Response('', { status: 503 }), 600_000],
		['answers with a page', async () => new Response('<html>'), 600_000],
		['gets too many requests', async () => new Response('', { status: 429 }), 60_000]
	])('fails when the site %s', async (_what, answer, restMs) => {
		fetchMock.mockImplementation(answer);
		await expect(create().searchTitle('Monster House', 'anime')).rejects.toMatchObject({
			name: 'ProviderUnavailableError',
			restMs
		});
	});
});
