import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestDb, type TestDatabase } from '../../../test/db-helper';
import { settings } from '#lib/server/db/schema.js';

const testDb: TestDatabase = createTestDb();

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	},
	get sqlite() {
		return testDb.sqlite;
	},
	initializeDatabase: vi.fn().mockResolvedValue(undefined)
}));
vi.mock('#lib/server/settings/secretSettings.js', () => ({
	decryptSettingValue: (_key: string, value: string) => value
}));

const { TvdbClient, TvdbUnavailableError } = await import('./tvdb');

const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();
const urls = () =>
	fetchMock.mock.calls.map(([url]) => url.replace('https://api4.thetvdb.com/v4', ''));

/** Answers a login with a new token each time, and the rest with `answer`. */
function serve(answer: (token: string) => Response) {
	let logins = 0;
	fetchMock.mockImplementation(async (url, init) => {
		if (url.endsWith('/login')) return Response.json({ data: { token: `token-${++logins}` } });
		const { Authorization = '' } = init?.headers as Record<string, string>;
		return answer(Authorization.replace('Bearer ', ''));
	});
}

const SCHEDULE = {
	data: { airsTime: '21:00', airsDays: { monday: true }, originalCountry: 'usa' }
};

describe('TvdbClient', () => {
	let key = 0;

	beforeEach(() => {
		// Another key each time: the token is kept between requests.
		testDb.db.delete(settings).run();
		testDb.db
			.insert(settings)
			.values({ key: 'tvdb_api_key', value: `key-${1000 + ++key}` })
			.run();
		fetchMock.mockReset();
		vi.stubGlobal('fetch', fetchMock);
	});

	afterEach(() => vi.unstubAllGlobals());

	it('signs in once for several requests', async () => {
		serve(() => Response.json(SCHEDULE));
		const client = new TvdbClient();

		expect(await client.getSeriesSchedule(1)).toMatchObject({ airTime: '21:00', country: 'usa' });
		await client.getSeriesSchedule(2);

		expect(urls()).toEqual(['/login', '/series/1/extended', '/series/2/extended']);
	});

	it('signs in again when the token is refused', async () => {
		serve((token) =>
			token === 'token-1' ? new Response(null, { status: 401 }) : Response.json(SCHEDULE)
		);

		expect(await new TvdbClient().getSeriesSchedule(1)).toMatchObject({ airTime: '21:00' });
		expect(urls()).toEqual(['/login', '/series/1/extended', '/login', '/series/1/extended']);
	});

	it('gives up on a series TVDB keeps refusing', async () => {
		serve(() => {
			if (fetchMock.mock.calls.length > 20) throw new Error('still asking');
			return new Response(null, { status: 401 });
		});

		expect(await new TvdbClient().getSeriesSchedule(1)).toBeNull();
		expect(urls()).toEqual(['/login', '/series/1/extended', '/login', '/series/1/extended']);
	});

	it('has no schedule to give when TVDB cannot be reached', async () => {
		fetchMock.mockRejectedValue(new TypeError('fetch failed'));

		expect(await new TvdbClient().getSeriesSchedule(1)).toBeNull();
	});

	it('says that the episodes could not be asked for when TVDB cannot be reached', async () => {
		fetchMock.mockRejectedValue(new TypeError('fetch failed'));

		await expect(new TvdbClient().getSeriesEpisodes(1)).rejects.toThrow(TvdbUnavailableError);
	});

	it('uses a new API key at once', async () => {
		serve(() => Response.json(SCHEDULE));
		const client = new TvdbClient();
		await client.getSeriesSchedule(1);

		testDb.db.update(settings).set({ value: 'another-key-0001' }).run();
		await client.getSeriesSchedule(1);

		expect(urls().filter((url) => url === '/login')).toHaveLength(2);
	});
});
