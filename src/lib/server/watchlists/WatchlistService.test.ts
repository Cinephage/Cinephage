import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	clearTestDb,
	createTestDb,
	destroyTestDb,
	type TestDatabase
} from '../../../test/db-helper';
import { createTestUser } from '../../../test/fixtures/auth.js';
import {
	movies,
	settings,
	user,
	watchlistAccounts,
	watchlistItems
} from '#lib/server/db/schema.js';
import { RequestError, type RequestErrorCode } from '#lib/server/requests/types.js';

const testDb: TestDatabase = createTestDb();

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	}
}));

const create = vi.hoisted(() => vi.fn());
vi.mock('#lib/server/requests/RequestService.js', () => ({
	getRequestService: () => ({ create })
}));
const fetchSeriesDetails = vi.hoisted(() => vi.fn());
vi.mock('#lib/server/library/LibraryAddService.js', () => ({ fetchSeriesDetails }));

const { WatchlistService } = await import('./WatchlistService.js');
const { saveTraktApp } = await import('#lib/server/trakt/TraktClient.js');

/** The watchlists of the two services, as their API answers. */
let plexList: { ratingKey: string; type: string; title: string; Guid?: { id: string }[] }[];
let traktMovies: { trakt: number; tmdb: number; title: string }[];
let traktTokens: number;
let refreshed: string[];
let plexStatus: number;
let plexTotal: boolean;
let plexRequests: RequestInit[];

const plexMovie = (key: string, tmdb?: number) => ({
	ratingKey: key,
	type: 'movie',
	title: `Movie ${key}`,
	...(tmdb ? { Guid: [{ id: 'imdb://tt1' }, { id: `tmdb://${tmdb}` }] } : {})
});

async function fakeFetch(input: string, init: RequestInit = {}): Promise<Response> {
	const url = new URL(input);
	const body = init.body ? JSON.parse(String(init.body)) : {};
	switch (`${url.host}${url.pathname}`) {
		case 'plex.tv/api/v2/pins':
			return Response.json({ id: 1, code: 'abcd' });
		case 'plex.tv/api/v2/pins/1':
			return Response.json({ authToken: 'plex-token' });
		case 'plex.tv/api/v2/user':
			return Response.json({ id: 7, username: 'jane' });
		case 'discover.provider.plex.tv/library/sections/watchlist/all': {
			plexRequests.push(init);
			if (plexStatus !== 200) return new Response('', { status: plexStatus });
			const start = Number(url.searchParams.get('X-Plex-Container-Start'));
			return Response.json({
				MediaContainer: {
					...(plexTotal ? { totalSize: plexList.length } : {}),
					Metadata: plexList.slice(start, start + 100)
				}
			});
		}
		case 'discover.provider.plex.tv/library/metadata/late':
			return Response.json({ MediaContainer: { Metadata: [plexMovie('late', 99)] } });
		case 'discover.provider.plex.tv/library/metadata/unknown':
			return Response.json({ MediaContainer: { Metadata: [plexMovie('unknown')] } });
		case 'auth.trakt.tv/oauth/device/code':
			return Response.json({
				device_code: 'device',
				user_code: 'ABCD1234',
				verification_url: 'https://auth.trakt.tv/activate',
				interval: 0,
				expires_in: 600
			});
		case 'auth.trakt.tv/oauth/token':
			refreshed.push(body.refresh_token);
		// falls through: both answer with new tokens
		case 'auth.trakt.tv/oauth/device/token':
			traktTokens += 1;
			return Response.json({
				access_token: `access-${traktTokens}`,
				refresh_token: `refresh-${traktTokens}`,
				expires_in: 604_800
			});
		case 'auth.trakt.tv/oauth/revoke':
			return Response.json({});
		case 'api.trakt.tv/users/settings':
			return Response.json({ user: { username: 'jane' } });
		case 'api.trakt.tv/users/me/watchlist/movies':
			return Response.json(
				traktMovies.map(({ title, trakt, tmdb }) => ({
					type: 'movie',
					movie: { title, year: 2020, ids: { trakt, tmdb } }
				}))
			);
		case 'api.trakt.tv/users/me/watchlist/shows':
			return Response.json([]);
	}
	throw new Error(`Unexpected request: ${input}`);
}

let service: InstanceType<typeof WatchlistService>;

afterAll(() => destroyTestDb(testDb));
afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

beforeEach(async () => {
	clearTestDb(testDb);
	testDb.db.delete(user).run();
	testDb.db.delete(settings).run();
	testDb.db
		.insert(user)
		.values([
			createTestUser({ id: 'viewer', username: 'viewer', email: 'v@test.local', role: 'user' }),
			createTestUser({ id: 'other', username: 'other', email: 'o@test.local', role: 'user' })
		])
		.run();
	create.mockReset().mockResolvedValue({});
	fetchSeriesDetails.mockReset();
	plexList = [];
	plexStatus = 200;
	plexTotal = true;
	plexRequests = [];
	traktMovies = [];
	traktTokens = 0;
	refreshed = [];
	vi.stubGlobal('fetch', fakeFetch);
	service = new WatchlistService();
});

async function link(provider: 'plex' | 'trakt') {
	if (provider === 'trakt') await saveTraktApp('client', 'secret');
	const { handle } = await service.startLink(provider, 'viewer');
	expect(await service.finishLink(provider, 'viewer', handle)).toBe('linked');
	return (await service.overview('viewer')).accounts[0];
}

const refuse = (code: RequestErrorCode) => new RequestError(code, code, 403);
const requestedIds = () => create.mock.calls.map(([, input]) => input.tmdbId);

describe('WatchlistService linking', () => {
	it('requests what is added later, not what was already on the list', async () => {
		plexList = [plexMovie('old', 1)];
		const account = await link('plex');
		expect(account).toMatchObject({ username: 'jane', existingCount: 1, lastIssue: null });
		expect(create).not.toHaveBeenCalled();

		plexList.push(plexMovie('new', 2));
		expect(await service.sync(account.id)).toEqual({ requested: 1, issue: null });
		expect(create).toHaveBeenCalledWith(
			{ id: 'viewer', role: 'user', banned: false },
			{ mediaType: 'movie', tmdbId: 2 }
		);

		await service.sync(account.id);
		expect(create).toHaveBeenCalledTimes(1);

		await service.update('viewer', account.id, { requestExisting: true });
		await service.sync(account.id);
		expect(requestedIds()).toEqual([2, 1]);
	});

	it('keeps the tokens encrypted and out of what the user sees', async () => {
		const account = await link('trakt');
		const row = testDb.db.select().from(watchlistAccounts).get()!;
		expect(JSON.stringify(row)).not.toMatch(/access-1|refresh-1/);
		expect(JSON.stringify(account)).not.toContain('oken');
	});

	it('lets only the person who started a link finish it', async () => {
		const { handle } = await service.startLink('plex', 'viewer');
		expect(await service.finishLink('plex', 'other', handle)).toBe('expired');
		expect(testDb.db.select().from(watchlistAccounts).all()).toEqual([]);
	});

	it('offers Trakt once the admin set it up, and keeps accounts apart', async () => {
		expect((await service.overview('viewer')).available).toEqual(['plex']);
		const account = await link('trakt');
		expect((await service.overview('viewer')).available).toContain('trakt');
		expect((await service.overview('other')).accounts).toEqual([]);
		await expect(service.unlink('other', account.id)).rejects.toThrow();
		await expect(service.update('other', account.id, { enabled: false })).rejects.toThrow();
		await expect(service.syncOwned('other', account.id)).rejects.toThrow();
	});
});

describe('WatchlistService sync', () => {
	it('looks up a title whose id Plex left out, and leaves one without TMDB id', async () => {
		const account = await link('plex');
		plexList = [plexMovie('late'), plexMovie('unknown')];
		await service.sync(account.id);
		expect(requestedIds()).toEqual([99]);
		expect(
			testDb.db
				.select()
				.from(watchlistItems)
				.all()
				.map(({ externalKey, outcome }) => [externalKey, outcome])
		).toEqual([
			['late', 'requested'],
			['unknown', 'unmatched']
		]);
	});

	it('asks for the seasons that have episodes, and waits for a show that has none', async () => {
		const account = await link('plex');
		plexList = [{ ...plexMovie('show', 5), type: 'show' }];
		fetchSeriesDetails.mockResolvedValueOnce({ seasons: [{ season_number: 0, episode_count: 3 }] });
		expect(await service.sync(account.id)).toEqual({ requested: 0, issue: null });

		fetchSeriesDetails.mockResolvedValueOnce({
			seasons: [
				{ season_number: 0, episode_count: 3 },
				{ season_number: 1, episode_count: 8 },
				{ season_number: 2, episode_count: 0 }
			]
		});
		await service.sync(account.id);
		expect(create.mock.calls[0][1]).toEqual({ mediaType: 'series', tmdbId: 5, seasons: [1] });
	});

	it('does not ask again for what is in the library or was declined', async () => {
		testDb.db.insert(movies).values({ id: 'm1', tmdbId: 1, title: 'A', path: 'A' }).run();
		const account = await link('plex');
		plexList = [plexMovie('here', 1), plexMovie('declined', 2)];
		create.mockRejectedValueOnce(refuse('cooldown'));
		expect(await service.sync(account.id)).toEqual({ requested: 0, issue: null });
		await service.sync(account.id);
		expect(requestedIds()).toEqual([2]);
	});

	it('waits for room when the quota is used up', async () => {
		const account = await link('plex');
		plexList = [plexMovie('a', 1), plexMovie('b', 2)];
		create.mockRejectedValueOnce(refuse('movie_quota'));
		expect(await service.sync(account.id)).toEqual({ requested: 0, issue: 'quota' });
		expect(create).toHaveBeenCalledTimes(1);
		expect(await service.sync(account.id)).toEqual({ requested: 2, issue: null });
	});

	it('goes on after a title that fails, and tries it again next time', async () => {
		const account = await link('plex');
		plexList = [plexMovie('a', 1), plexMovie('b', 2)];
		create.mockRejectedValueOnce(new Error('TMDB is down'));
		expect(await service.sync(account.id)).toEqual({ requested: 1, issue: 'unavailable' });
		await service.sync(account.id);
		expect(requestedIds()).toEqual([1, 2, 1]);
	});

	it('asks again for a title taken off the list and added back, but not after an empty answer', async () => {
		const account = await link('plex');
		plexList = [plexMovie('a', 1), plexMovie('b', 2)];
		await service.sync(account.id);
		const both = plexList;

		plexList = [];
		await service.sync(account.id);
		plexList = both;
		await service.sync(account.id);
		expect(requestedIds()).toEqual([1, 2]);

		plexList = [both[0]];
		await service.sync(account.id);
		plexList = both;
		await service.sync(account.id);
		expect(requestedIds()).toEqual([1, 2, 2]);
	});

	it('says when the link has to be made again', async () => {
		const account = await link('plex');
		plexStatus = 401;
		expect(await service.sync(account.id)).toEqual({ requested: 0, issue: 'auth' });
		expect((await service.overview('viewer')).accounts[0].lastIssue).toBe('auth');
	});

	it('stops when the account is unlinked while titles are being requested', async () => {
		const account = await link('plex');
		plexList = [plexMovie('a', 1), plexMovie('b', 2), plexMovie('c', 3)];
		create.mockImplementationOnce(() => service.unlink('viewer', account.id));
		expect((await service.sync(account.id)).requested).toBe(1);
		expect(requestedIds()).toEqual([1]);
	});

	it('follows a switch or a ban that comes while titles are being requested', async () => {
		const account = await link('plex');
		plexList = [plexMovie('a', 1), plexMovie('b', 2), plexMovie('c', 3)];
		create.mockImplementationOnce(() => service.update('viewer', account.id, { enabled: false }));
		expect((await service.sync(account.id)).requested).toBe(1);

		await service.update('viewer', account.id, { enabled: true });
		create.mockImplementationOnce(async () => {
			testDb.db.update(user).set({ banned: 1 }).where(eq(user.id, 'viewer')).run();
		});
		await service.sync(account.id);
		expect(create.mock.calls.map(([requester]) => requester.banned)).toEqual([false, false, true]);
	});

	it('does not take a list without its length for the whole list', async () => {
		const account = await link('plex');
		plexList = [plexMovie('a', 1), plexMovie('b', 2)];
		await service.sync(account.id);
		plexTotal = false;
		plexList = [plexList[0]];
		expect(await service.sync(account.id)).toEqual({ requested: 0, issue: 'unavailable' });
		expect(testDb.db.select().from(watchlistItems).all()).toHaveLength(2);
	});

	it('leaves a refused token alone for a day, except when asked to try', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		const account = await link('plex');
		plexStatus = 401;
		await service.syncAll();
		plexRequests = [];
		await service.syncAll();
		expect(plexRequests).toHaveLength(0);
		await service.syncOwned('viewer', account.id);
		expect(plexRequests).toHaveLength(1);

		vi.setSystemTime(Date.now() + 25 * 60 * 60 * 1000);
		plexStatus = 200;
		await service.syncAll();
		await service.syncAll();
		expect(plexRequests).toHaveLength(3);
	});

	it('does not take the Plex token along to another address', async () => {
		await link('plex');
		expect(plexRequests.map(({ redirect }) => redirect)).toEqual(['error']);
	});

	it('renews a Trakt token before it ends, and uses each refresh token once', async () => {
		const account = await link('trakt');
		const expire = () =>
			testDb.db.update(watchlistAccounts).set({ tokenExpiresAt: '2020-01-01T00:00:00Z' }).run();
		traktMovies = [{ trakt: 1, tmdb: 11, title: 'A' }];
		expire();
		await Promise.all([service.sync(account.id), service.sync(account.id)]);
		expire();
		await service.sync(account.id);
		expect(refreshed).toEqual(['refresh-1', 'refresh-2']);
		expect(requestedIds()).toEqual([11]);
	});

	it('only syncs the watchlists that are on', async () => {
		const account = await link('plex');
		plexList = [plexMovie('a', 1)];
		await service.update('viewer', account.id, { enabled: false });
		expect(await service.syncAll()).toEqual({ requested: 0, errors: 0 });
		await service.update('viewer', account.id, { enabled: true, requestMovies: false });
		expect(await service.syncAll()).toEqual({ requested: 0, errors: 0 });
		await service.update('viewer', account.id, { requestMovies: true });
		expect(await service.syncAll()).toEqual({ requested: 1, errors: 0 });
	});
});
