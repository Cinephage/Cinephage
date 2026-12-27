/**
 * The detail pages hand the signed-in viewer to the requestable check and put
 * its answer on the title.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const canRequestFromLibrary = vi.hoisted(() => vi.fn(async () => true));
vi.mock('#lib/server/requests/requestable.js', () => ({ canRequestFromLibrary }));

vi.mock('#lib/server/tmdb.js', () => ({
	tmdb: {
		isConfigured: vi.fn(async () => true),
		getTVShow: vi.fn(async () => ({ seasons: [{ season_number: 1, episode_count: 2 }] })),
		getMovie: vi.fn(async () => ({}))
	}
}));
vi.mock('#lib/server/library/status.js', () => ({
	enrichWithLibraryStatus: vi.fn(async () => []),
	getLibraryStatus: vi.fn(async () => ({})),
	filterBlockedMedia: vi.fn(async () => []),
	getRequestStateMap: vi.fn(async () => ({}))
}));
vi.mock('#lib/server/settings/KeywordBlocklistService.js', () => ({
	keywordBlocklistService: { getBlockedKeywordIds: vi.fn(async () => []) }
}));

vi.mock('#lib/server/db/index.js', async () => {
	const { createTestDb } = await import('../../test/db-helper.js');
	return createTestDb();
});

const tvPage = await import('./tv/[id]/+page.server.js');
const moviePage = await import('./movie/[id]/+page.server.js');

const locals = { user: { id: 'viewer', role: 'user' } };
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const run = (load: unknown): Promise<any> =>
	(load as (event: unknown) => Promise<unknown>)({ params: { id: '77' }, locals });

describe('requestable on the detail pages', () => {
	beforeEach(() => {
		canRequestFromLibrary.mockClear();
	});

	it('asks for a series with its season list', async () => {
		const data = await run(tvPage.load);

		expect(data.tv.requestable).toBe(true);
		expect(canRequestFromLibrary).toHaveBeenCalledWith(locals.user, {
			mediaType: 'series',
			tmdbId: 77,
			seasons: [{ season_number: 1, episode_count: 2 }]
		});
	});

	it('asks for a movie', async () => {
		const data = await run(moviePage.load);

		expect(data.movie.requestable).toBe(true);
		expect(canRequestFromLibrary).toHaveBeenCalledWith(locals.user, {
			mediaType: 'movie',
			tmdbId: 77
		});
	});
});
