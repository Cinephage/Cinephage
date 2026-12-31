/**
 * Endpoint tests for the watchlists of a user as an admin sees and switches
 * them, and for what the sync then does with a link switched on that way.
 */

import { describe, it, expect, afterAll, afterEach, beforeEach, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import {
	createTestDb,
	destroyTestDb,
	clearTestDb,
	type TestDatabase
} from '../../../../../../test/db-helper';
import {
	requestNotifications,
	settings,
	user,
	watchlistAccounts,
	watchlistItems
} from '#lib/server/db/schema.js';
import { createTestUser } from '../../../../../../test/fixtures/auth.js';
import { createRequest, createRequestEvent } from '../../../../../../test/api-helper.js';
import { RequestError } from '#lib/server/requests/types.js';

const testDb: TestDatabase = createTestDb();

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	}
}));

const mockLogger = vi.hoisted(() => ({
	info: vi.fn(),
	warn: vi.fn(),
	error: vi.fn(),
	debug: vi.fn(),
	child: vi.fn().mockReturnThis(),
	fatal: vi.fn(),
	trace: vi.fn()
}));
vi.mock('#lib/logging/index.js', () => ({
	logger: mockLogger,
	createChildLogger: vi.fn(() => mockLogger),
	createRequestLogger: vi.fn(() => mockLogger),
	runWithLogContext: vi.fn((_ctx: unknown, fn: () => unknown) => fn())
}));

const create = vi.hoisted(() => vi.fn());
vi.mock('#lib/server/requests/RequestService.js', () => ({
	getRequestService: () => ({ create })
}));

const { GET } = await import('./+server.js');
const { PATCH } = await import('./[id]/+server.js');
const { WatchlistService } = await import('#lib/server/watchlists/WatchlistService.js');
const { encryptCredential } = await import('#lib/server/crypto/credentialsCrypto.js');

const ADMIN_ID = 'test-admin-user';
const OWNER_ID = 'test-user-user';
const OTHER_ID = 'other-user';
const TOKEN = 'invented-watchlist-token';

type Auth = 'admin' | 'user' | false;
type Handler = (event: never) => Response | Promise<Response>;

async function call(
	handler: Handler,
	method: string,
	params: Record<string, string>,
	body?: unknown,
	auth: Auth = 'admin'
) {
	const url = 'http://localhost/api/settings/users/x/watchlists';
	const request = createRequest(method, body, { url, auth });
	const response = await handler(createRequestEvent(request, params, { url, auth }) as never);
	const text = await response.text();
	return { status: response.status, text, data: JSON.parse(text) };
}

const list = (userId = OWNER_ID, auth: Auth = 'admin') =>
	call(GET as Handler, 'GET', { userId }, undefined, auth);
const change = (body: unknown, params: { userId?: string; id?: string } = {}, auth?: Auth) =>
	call(PATCH as Handler, 'PATCH', { userId: OWNER_ID, id: 'link-1', ...params }, body, auth);

const link = () =>
	testDb.db.select().from(watchlistAccounts).where(eq(watchlistAccounts.id, 'link-1')).get()!;
const feed = () => testDb.db.select().from(requestNotifications).all();

/** What is on the Plex watchlist, by key and TMDB id. */
let plexList: [string, number][];

afterAll(() => destroyTestDb(testDb));
afterEach(() => vi.unstubAllGlobals());

beforeEach(() => {
	vi.clearAllMocks();
	create.mockReset();
	clearTestDb(testDb);
	testDb.db.delete(requestNotifications).run();
	testDb.db.delete(user).run();
	testDb.db.delete(settings).run();
	testDb.db
		.insert(user)
		.values([
			createTestUser({ id: ADMIN_ID, username: 'admin', email: 'a@test.local', role: 'admin' }),
			createTestUser({ id: OWNER_ID, username: 'owner', email: 'o@test.local', role: 'user' }),
			createTestUser({ id: OTHER_ID, username: 'other', email: 'p@test.local', role: 'user' })
		])
		.run();
	testDb.db
		.insert(watchlistAccounts)
		.values({
			id: 'link-1',
			userId: OWNER_ID,
			provider: 'plex',
			username: 'account.example',
			enabled: false,
			accessToken: encryptCredential('watchlist-token', 'link-1', TOKEN)
		})
		.run();
	plexList = [['a', 1]];
	vi.stubGlobal('fetch', async () =>
		Response.json({
			MediaContainer: {
				totalSize: plexList.length,
				Metadata: plexList.map(([ratingKey, tmdb]) => ({
					ratingKey,
					type: 'movie',
					title: `Invented Movie ${ratingKey}`,
					Guid: [{ id: `tmdb://${tmdb}` }]
				}))
			}
		})
	);
});

describe('who may', () => {
	it.each([
		['nobody signed in', false as const, 401],
		['a user, even the owner', 'user' as const, 403]
	])('refuses %s', async (_name, auth, status) => {
		expect((await list(OWNER_ID, auth)).status).toBe(status);
		expect((await change({ enabled: true }, {}, auth)).status).toBe(status);
		expect(link().enabled).toBe(false);
		expect(feed()).toEqual([]);
	});

	it('knows no unknown user', async () => {
		expect((await list('nobody')).status).toBe(404);
		expect((await change({ enabled: true }, { userId: 'nobody' })).status).toBe(404);
	});

	it('does not change a link through another user', async () => {
		expect((await change({ enabled: true }, { userId: OTHER_ID })).status).toBe(404);
		expect((await change({ enabled: true }, { id: 'absent' })).status).toBe(404);
		expect((await list(OTHER_ID)).data.accounts).toEqual([]);
		expect(link().enabled).toBe(false);
		expect(feed()).toEqual([]);
		expect(mockLogger.info).not.toHaveBeenCalled();
	});
});

describe('GET', () => {
	it('shows the links without tokens or what is on the lists', async () => {
		testDb.db
			.insert(watchlistItems)
			.values({
				accountId: 'link-1',
				externalKey: 'k',
				title: 'Invented Title',
				outcome: 'existing'
			})
			.run();

		const { status, data, text } = await list();

		expect(status).toBe(200);
		expect(data.accounts).toEqual([
			{
				id: 'link-1',
				provider: 'plex',
				username: 'account.example',
				enabled: false,
				requestMovies: true,
				requestSeries: true,
				lastSyncedAt: null,
				lastIssue: null,
				requestedCount: 0,
				existingCount: 1
			}
		]);
		expect(text).not.toContain(TOKEN);
		expect(text).not.toContain(link().accessToken);
		expect(text).not.toMatch(/token|Invented Title/i);
	});
});

describe('PATCH', () => {
	it.each([
		['nothing', {}],
		['the backlog', { requestExisting: true }],
		['the backlog along with a switch', { enabled: true, requestExisting: true }],
		['an unknown key', { enabled: true, userId: OTHER_ID }],
		['no boolean', { enabled: 'yes' }],
		['no object', []]
	])('refuses a body with %s', async (_name, body) => {
		const before = link();

		expect((await change(body)).status).toBe(400);
		expect(link()).toEqual(before);
		expect(feed()).toEqual([]);
	});

	it.each([[{ enabled: true }], [{ requestMovies: false }], [{ requestSeries: false }]])(
		'makes the change %o, logs it and tells the owner',
		async (changes) => {
			const before = link();

			expect((await change(changes)).status).toBe(200);

			expect(link()).toEqual({ ...before, ...changes });
			expect(mockLogger.info).toHaveBeenCalledWith(
				{ adminId: ADMIN_ID, userId: OWNER_ID, accountId: 'link-1', changes },
				'[Watchlist] An administrator changed a watchlist link'
			);
			expect(JSON.stringify(mockLogger.info.mock.calls)).not.toContain(TOKEN);
			expect(feed()).toMatchObject([
				{ userId: OWNER_ID, event: 'watchlist_changed', payload: { title: 'Plex' } }
			]);
		}
	);

	it('says nothing when nothing changes', async () => {
		expect((await change({ enabled: false, requestMovies: true })).status).toBe(200);

		expect(mockLogger.info).not.toHaveBeenCalled();
		expect(feed()).toEqual([]);
	});

	it('does not tell admins about their own link', async () => {
		testDb.db.update(watchlistAccounts).set({ userId: ADMIN_ID }).run();

		expect((await change({ enabled: true }, { userId: ADMIN_ID })).status).toBe(200);

		expect(feed()).toEqual([]);
		expect(mockLogger.info).toHaveBeenCalled();
	});
});

describe('the sync of a link an admin switched on', () => {
	const sync = () => new WatchlistService().syncAll();

	it('only remembers the list the first time, without the owner signing in', async () => {
		await change({ enabled: true });

		expect(await sync()).toEqual({ requested: 0, errors: 0 });

		expect(create).not.toHaveBeenCalled();
		expect(link().lastSyncedAt).not.toBeNull();
	});

	it('requests what was added since a link was last read, also while it was off', async () => {
		await change({ enabled: true });
		await sync();
		await change({ enabled: false });
		plexList.push(['b', 2]);
		await sync();
		expect(create).not.toHaveBeenCalled();

		await change({ enabled: true });

		expect(await sync()).toEqual({ requested: 1, errors: 0 });
		expect(create.mock.calls).toEqual([
			[
				{ id: OWNER_ID, role: 'user', banned: false },
				{ mediaType: 'movie', tmdbId: 2 }
			]
		]);
	});

	it.each(['banned', 'requests_disabled', 'requesting_disabled'] as const)(
		'requests nothing while requests are refused with %s, and asks again later',
		async (code) => {
			await change({ enabled: true });
			await sync();
			plexList.push(['b', 2]);
			create.mockRejectedValueOnce(new RequestError(code, 'refused', 403));

			expect(await sync()).toEqual({ requested: 0, errors: 0 });
			expect(link().lastIssue).toBe('requests_off');

			expect(await sync()).toEqual({ requested: 1, errors: 0 });
		}
	);

	it('asks for a banned owner as banned', async () => {
		await change({ enabled: true });
		await sync();
		testDb.db.update(user).set({ banned: 1 }).where(eq(user.id, OWNER_ID)).run();
		plexList.push(['b', 2]);

		await sync();

		expect(create.mock.calls[0][0]).toMatchObject({ banned: true });
	});
});
