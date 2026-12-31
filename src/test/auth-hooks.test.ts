/**
 * Integration tests for the REAL hooks chain with the REAL Better Auth
 * instance (src/hooks.server.ts + src/lib/server/auth).
 *
 * Unlike streaming-auth.test.ts (which mocks auth), these tests run the actual
 * auth construction against a throwaway database and drive requests through
 * `handle` inside a fake SvelteKit request store - the same store machinery
 * production uses - so `sveltekitCookies`/`sequence`/`getRequestEvent` all
 * behave as they do at runtime.
 *
 * Test order matters: fresh-install behavior first, then the sole admin is
 * created through the hook chain, and later tests use that session.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { isHttpError, isRedirect, type RequestEvent } from '@sveltejs/kit';
import crypto from 'node:crypto';
import { eq } from 'drizzle-orm';
import { resolveAppVersion } from '#lib/server/version.js';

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

vi.mock('#lib/server/services/initializer.js', () => ({
	ensureServicesInitialized: vi.fn().mockResolvedValue(undefined)
}));

vi.mock('#lib/server/services/shutdown.js', () => ({}));

const harness = await import('./auth-test-harness.js').then((m) =>
	m.createAuthTestHarness({ withHooks: true })
);
const { db } = await import('#lib/server/db/index.js');
const {
	user,
	authRateLimits,
	channelLineupItems,
	libraries,
	livetvAccounts,
	livetvChannels,
	movies,
	userHiddenLibraries
} = await import('#lib/server/db/schema.js');
const { ensureArrApiKey, ensureDefaultApiKeysForUser, regenerateRecoverableApiKey } =
	await import('#lib/server/auth/api-keys.js');
const { getSystemSettingsService } = await import('#lib/server/settings/SystemSettingsService.js');
const { channelLineupService } = await import('#lib/server/livetv/lineup/ChannelLineupService.js');
const { GET: playlist } = await import('../routes/api/livetv/playlist.m3u/+server');
const { getPlaySessionService } = await import('#lib/server/livetv/player/PlaySessionService.js');
const { mintLivePlayToken } = await import('#lib/server/livetv/player/play-token.js');
const tunerHandlers = {
	'/discover.json': (await import('../routes/(hdhomerun)/discover.json/+server')).GET,
	'/lineup_status.json': (await import('../routes/(hdhomerun)/lineup_status.json/+server')).GET,
	'/lineup.json': (await import('../routes/(hdhomerun)/lineup.json/+server')).GET
};

const USERNAME = 'testcurator';
const EMAIL = 'curator@test.local';
const PASSWORD = 'correct-horse-battery';

let sessionCookies: Record<string, string> = {};
let viewerCookies: Record<string, string> = {};
let adminUserId = '';
// Created once by the arr-compat block (ensureDefaultApiKeysForUser is
// idempotent) and reused by the streaming gate block.
let mainKey = '';
let streamingKey = '';
let streamingKeyId = '';

beforeEach(() => {
	// Better Auth's database-backed limiter counts every auth request across
	// tests (max 5 per 15 min); reset it so each test measures only itself.
	db.delete(authRateLimits).run();
});

afterAll(() => {
	harness.cleanup();
});

describe('hooks chain - fresh install', () => {
	it('redirects anonymous page requests to /setup', async () => {
		const { event } = harness.makeEvent('GET', '/');

		await expect(harness.callHandle(event)).rejects.toSatisfy((error: unknown) => {
			expect(isRedirect(error)).toBe(true);
			if (isRedirect(error)) {
				expect(error.status).toBe(302);
				expect(error.location).toBe('/setup');
			}
			return true;
		});
	});

	it('serves /setup and /health without a session', async () => {
		const setupPage = harness.makeEvent('GET', '/setup');
		const setupResponse = await harness.callHandle(setupPage.event);
		expect(setupResponse.status).toBe(200);

		const health = harness.makeEvent('GET', '/health');
		const healthResponse = await harness.callHandle(health.event);
		expect(healthResponse.status).toBe(200);
	});
});

describe('hooks chain - setup via the auth route', () => {
	it('signs the first user up through the full hook chain and issues a session cookie', async () => {
		// JSON requests skip csrfGuard by design; only form posts are checked.
		const { event } = harness.makeEvent('POST', '/api/auth/sign-up/email', {
			headers: {
				'content-type': 'application/json',
				origin: 'http://localhost:5173'
			},
			body: JSON.stringify({
				email: EMAIL,
				password: PASSWORD,
				name: 'Test Curator',
				username: USERNAME
			})
		});

		const response = await harness.callHandle(event);
		expect(response.status).toBe(200);

		const row = db.select().from(user).all()[0];
		expect(row?.role).toBe('admin');
		adminUserId = row!.id;

		const responseCookies = harness.extractCookies(response);
		expect(Object.keys(responseCookies).some((name) => name.includes('session_token'))).toBe(true);
		// NOTE: the sveltekitCookies plugin never fires for handler-driven
		// requests (better-auth returns cookies on the Response itself), so the
		// event cookie jar is intentionally not asserted here.

		// Auth responses now flow through the shared response tail: correlation
		// IDs and security headers apply to /api/auth like every other route.
		expect(response.headers.get('x-correlation-id')).toBeTruthy();
		expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff');

		sessionCookies = responseCookies;
	});
});

describe('hooks chain - authenticated routing', () => {
	it('populates locals.user/session for cookie-authenticated API requests', async () => {
		const { event } = harness.makeEvent('GET', '/api/activity', {
			headers: { cookie: harness.cookieHeader(sessionCookies) }
		});

		const response = await harness.callHandle(event);
		expect(response.status).toBe(200);
		expect(event.locals.user?.id).toBe(adminUserId);
		expect(event.locals.user?.role).toBe('admin');
		expect(event.locals.session?.userId).toBe(adminUserId);
	});

	it('returns 401 JSON for anonymous API requests once setup is complete', async () => {
		const { event } = harness.makeEvent('GET', '/api/activity');

		const response = await harness.callHandle(event);
		expect(response.status).toBe(401);
		const body = (await response.json()) as { code?: string };
		expect(body.code).toBe('UNAUTHORIZED');
	});

	it('keeps /login public once setup is complete', async () => {
		const { event } = harness.makeEvent('GET', '/login');
		const response = await harness.callHandle(event);
		expect(response.status).toBe(200);
	});

	it('redirects authenticated users away from /login', async () => {
		const { event } = harness.makeEvent('GET', '/login', {
			headers: { cookie: harness.cookieHeader(sessionCookies) }
		});

		await expect(harness.callHandle(event)).rejects.toSatisfy((error: unknown) => {
			expect(isRedirect(error)).toBe(true);
			if (isRedirect(error)) {
				expect(error.status).toBe(302);
				expect(error.location).toBe('/');
			}
			return true;
		});
	});
});

describe('hooks chain - API key authentication (arr-compatible)', () => {
	it('creates managed keys for the admin session', async () => {
		const sessionHeaders = new Headers({ cookie: harness.cookieHeader(sessionCookies) });
		const keys = await ensureDefaultApiKeysForUser(adminUserId, sessionHeaders);
		expect(keys.mainKey?.key).toMatch(/^cinephage_/);
		expect(keys.streamingKey?.key).toMatch(/^cinephage_/);
		mainKey = keys.mainKey!.key;
		streamingKey = keys.streamingKey!.key;
		streamingKeyId = keys.streamingKey!.id;
	});

	it('authenticates via the x-api-key header', async () => {
		const { event } = harness.makeEvent('GET', '/api/activity', {
			headers: { 'x-api-key': mainKey }
		});

		const response = await harness.callHandle(event);
		expect(response.status).toBe(200);
		expect(event.locals.user?.id).toBe(adminUserId);
		expect(event.locals.apiKey).toBe(mainKey);
	});

	it('authenticates via the ?apikey= query parameter on arr-compat routes (Seerr-style arr clients)', async () => {
		const { event } = harness.makeEvent(
			'GET',
			'/api/radarr/api/v3/system-status?apikey=' + encodeURIComponent(mainKey)
		);

		const response = await harness.callHandle(event);
		expect(response.status).toBe(200);
		expect(event.locals.user?.id).toBe(adminUserId);
	});

	it('rejects ?apikey= outside the arr-compat routes - query-param credentials leak into proxy logs', async () => {
		const { event } = harness.makeEvent(
			'GET',
			'/api/activity?apikey=' + encodeURIComponent(mainKey)
		);

		const response = await harness.callHandle(event);
		expect(response.status).toBe(401);
		expect(event.locals.user).toBeNull();
	});

	it('rejects an invalid API key without falling back to a session', async () => {
		const { event } = harness.makeEvent('GET', '/api/activity', {
			headers: { 'x-api-key': 'cinephage_invalid_key' }
		});

		const response = await harness.callHandle(event);
		expect(response.status).toBe(401);
	});

	it('never bridges a streaming-scoped key to the general API - not even for its owner', async () => {
		// Streaming keys live in .m3u/.strm URLs that proxies and media
		// servers log routinely. If one leaked, it must not grant full API
		// access to the (admin) owner account.
		const { event } = harness.makeEvent('GET', '/api/activity', {
			headers: { 'x-api-key': streamingKey }
		});

		const response = await harness.callHandle(event);
		expect(response.status).toBe(401);
		expect(event.locals.user).toBeNull();
	});
});

describe('hooks chain - API key of the Radarr/Sonarr layer', () => {
	let arrKey = '';
	const send = async (path: string, isSubRequest = false, key = arrKey) => {
		const { event } = harness.makeEvent('GET', path, { headers: { 'x-api-key': key } });
		Object.assign(event, { isSubRequest });
		const { status } = await harness.callHandle(event);
		return { status, userId: event.locals.user?.id ?? null };
	};

	it('is created once', async () => {
		const headers = new Headers({ cookie: harness.cookieHeader(sessionCookies) });
		const created = await ensureArrApiKey(adminUserId, headers);
		arrKey = created!.key;
		expect(arrKey).toMatch(/^cinephage_/);
		expect((await ensureArrApiKey(adminUserId, headers))?.key).toBe(arrKey);
	});

	it('acts for its owner on the layer, from the header or the query', async () => {
		const allowed = { status: 200, userId: adminUserId };
		expect(await send('/api/radarr/api/v3/movie')).toEqual(allowed);
		expect(await send('/api/sonarr/api/v3/series')).toEqual(allowed);
		const { event } = harness.makeEvent('GET', `/api/sonarr/api/v3/queue?apikey=${arrKey}`);
		expect((await harness.callHandle(event)).status).toBe(200);
	});

	it.each([
		'/api/activity',
		'/api/settings/system/api-keys',
		'/api/library/movies',
		'/api/search',
		'/api/settings/blocklist',
		'/api/streaming/library/movie/some-file',
		'/api/calendar/feed.ics',
		'/api/auth/list-sessions'
	])('is refused on %s', async (path) => {
		expect(await send(path)).toEqual({ status: 401, userId: null });
	});

	it('lets the layer call the routes it needs, and no other', async () => {
		expect((await send('/api/library/movies', true)).userId).toBe(adminUserId);
		expect((await send('/api/settings/blocklist', true)).userId).toBe(adminUserId);
		expect((await send('/api/settings/system/api-keys', true)).status).toBe(401);
	});

	it('does not open the layer to a streaming key', async () => {
		expect((await send('/api/radarr/api/v3/movie', false, streamingKey)).status).toBe(401);
		expect((await send('/api/library/movies', true, streamingKey)).status).toBe(401);
	});

	it('keeps its limits when it is made again', async () => {
		const headers = new Headers({ cookie: harness.cookieHeader(sessionCookies) });
		const old = arrKey;
		const { id } = (await ensureArrApiKey(adminUserId, headers))!;
		arrKey = (await regenerateRecoverableApiKey({ keyId: id, userId: adminUserId, headers }))!.key;
		expect((await send('/api/radarr/api/v3/movie', false, old)).status).toBe(401);
		expect((await send('/api/radarr/api/v3/movie')).status).toBe(200);
		expect((await send('/api/activity')).status).toBe(401);
	});
});

describe('hooks chain - streaming API key gate', () => {
	it('accepts a streaming-scoped key', async () => {
		const { event } = harness.makeEvent('GET', '/api/streaming/library/movie/some-file', {
			headers: { 'x-api-key': streamingKey }
		});

		const response = await harness.callHandle(event);
		expect(response.status).toBe(200);
		expect(event.locals.apiKey).toBe(streamingKey);
	});

	it('accepts the main key through the full-access fallback', async () => {
		const { event } = harness.makeEvent('GET', '/api/streaming/library/movie/some-file', {
			headers: { 'x-api-key': mainKey }
		});

		const response = await harness.callHandle(event);
		expect(response.status).toBe(200);
	});

	it('returns 401 for a key without streaming permissions', async () => {
		const { event } = harness.makeEvent('GET', '/api/streaming/library/movie/some-file', {
			headers: { 'x-api-key': 'cinephage_invalid_key' }
		});

		const response = await harness.callHandle(event);
		expect(response.status).toBe(401);
	});

	it('returns 401 API_KEY_REQUIRED when no key is presented', async () => {
		const { event } = harness.makeEvent('GET', '/api/streaming/library/movie/some-file');

		const response = await harness.callHandle(event);
		expect(response.status).toBe(401);
		const body = (await response.json()) as { code?: string };
		expect(body.code).toBe('API_KEY_REQUIRED');
	});
});

describe('hooks chain - HDHomeRun tuner', () => {
	function basic(key: string, username = 'tuner') {
		return `Basic ${Buffer.from(`${username}:${key}`).toString('base64')}`;
	}

	function getTuner(
		path: keyof typeof tunerHandlers,
		headers?: Record<string, string>,
		query = ''
	) {
		const { event } = harness.makeEvent('GET', `${path}${query}`, { headers });
		event.route.id = `/(hdhomerun)${path}`;
		const handler = tunerHandlers[path] as (event: RequestEvent) => Response | Promise<Response>;
		return harness.withStore(event, () =>
			harness.handle!({ event, resolve: async (resolved) => handler(resolved) })
		);
	}

	it('advertises a checksum-valid device and a ready cable lineup without disclosing credentials', async () => {
		const randomPrefix = vi.spyOn(crypto, 'randomInt').mockImplementationOnce(() => 0x1234567);
		const response = await getTuner('/discover.json').finally(() => randomPrefix.mockRestore());
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			FriendlyName: 'Cinephage',
			Manufacturer: 'TypeScript',
			ModelNumber: 'Cinephage-Tuner',
			FirmwareName: 'cinephage-hdhomerun',
			FirmwareVersion: resolveAppVersion(),
			DeviceID: '12345674', // libhdhomerun validator vector for the prefix 1234567.
			BaseURL: 'http://localhost:5173',
			LineupURL: 'http://localhost:5173/lineup.json',
			TunerCount: 2
		});
		const status = await getTuner('/lineup_status.json');
		expect(await status.json()).toEqual({
			ScanInProgress: 0,
			ScanPossible: 0,
			Source: 'Cable',
			SourceList: ['Cable']
		});
		const empty = await getTuner('/lineup.json', { authorization: basic(streamingKey) });
		expect(await empty.json()).toEqual([]);
		expect(empty.headers.get('cache-control')).toBe('no-store');
	});

	it('challenges missing, malformed, invalid, wrong-username and main credentials', async () => {
		const rejected: Record<string, string>[] = [
			{},
			{ cookie: harness.cookieHeader(sessionCookies) },
			{ 'x-api-key': streamingKey },
			{ authorization: 'Basic !' },
			{ authorization: basic('wrong-key') },
			{ authorization: basic(streamingKey, 'wrong-user') },
			{ authorization: basic(mainKey) }
		];
		for (const headers of rejected) {
			const response = await getTuner('/lineup.json', headers, `?api_key=${streamingKey}`);
			expect(response.status).toBe(401);
			expect(response.headers.get('location')).toBeNull();
			expect(response.headers.get('www-authenticate')).toMatch(/^Basic /);
			expect(await response.text()).not.toContain(streamingKey);
		}
		const discovery = await getTuner('/discover.json', { authorization: basic('wrong-key') });
		expect(discovery.status).toBe(401);
		const unrelated = harness.makeEvent('GET', '/api/activity', {
			headers: { authorization: basic(streamingKey) }
		});
		expect((await harness.callHandle(unrelated.event)).status).toBe(401);
	});

	it('falls back to the request origin when the saved export address is malformed', async () => {
		const settings = getSystemSettingsService();
		await settings.setExternalUrl('http://invalid host');
		try {
			const response = await getTuner('/discover.json');
			expect(await response.json()).toMatchObject({
				BaseURL: 'http://localhost:5173',
				LineupURL: 'http://localhost:5173/lineup.json'
			});
		} finally {
			await settings.setExternalUrl(null);
		}
	});

	it('exports saved order and M3U numbers and keeps its identity across edits and key rotation', async () => {
		const settings = getSystemSettingsService();
		const base = 'https://cinephage.test/media';
		await settings.setExternalUrl(base);
		try {
			const discover = await (await getTuner('/discover.json')).json();
			expect(discover).toMatchObject({ BaseURL: base, LineupURL: `${base}/lineup.json` });

			const accountId = 'tuner-test-account';
			db.insert(livetvAccounts)
				.values({ id: accountId, name: 'Tuner test', providerType: 'm3u' })
				.run();
			db.insert(livetvChannels)
				.values([
					{
						id: 'provider',
						accountId,
						providerType: 'm3u',
						externalId: 'provider',
						name: 'Provider',
						number: '12 HD'
					},
					{
						id: 'custom',
						accountId,
						providerType: 'm3u',
						externalId: 'custom',
						name: 'Original',
						number: '81'
					},
					{
						id: 'fallback',
						accountId,
						providerType: 'm3u',
						externalId: 'fallback',
						name: 'Fallback',
						number: '12345678-1234-1234-1234-123456789012'
					}
				])
				.run();
			db.insert(channelLineupItems)
				.values([
					{ id: 'provider-item', accountId, channelId: 'provider', position: 1, channelNumber: 12 },
					{ id: 'fallback-item', accountId, channelId: 'fallback', position: 2, channelNumber: 20 },
					{
						id: 'custom-item',
						accountId,
						channelId: 'custom',
						position: 3,
						channelNumber: 30,
						customName: 'Renamed'
					}
				])
				.run();

			const lineup = await getTuner('/lineup.json', { authorization: basic(streamingKey) });
			const channels = [
				{
					GuideNumber: '12',
					GuideName: 'Provider',
					URL: `${base}/api/livetv/stream/provider-item.ts?api_key=${streamingKey}`
				},
				{
					GuideNumber: '20',
					GuideName: 'Fallback',
					URL: `${base}/api/livetv/stream/fallback-item.ts?api_key=${streamingKey}`
				},
				{
					GuideNumber: '30',
					GuideName: 'Renamed',
					URL: `${base}/api/livetv/stream/custom-item.ts?api_key=${streamingKey}`
				}
			];
			expect(await lineup.json()).toEqual(channels);
			const { event } = harness.makeEvent(
				'GET',
				`/api/livetv/playlist.m3u?api_key=${streamingKey}`
			);
			const m3uResponse = await playlist({
				...event,
				route: { id: '/api/livetv/playlist.m3u' }
			});
			const m3u = await m3uResponse.text();
			expect([...m3u.matchAll(/tvg-chno="(\d+)"/g)].map((match) => match[1])).toEqual(
				channels.map((channel) => channel.GuideNumber)
			);
			expect(m3u.split('\n').filter((line) => line.startsWith('https://'))).toEqual(
				channels.map((channel) => channel.URL)
			);

			await channelLineupService.updateChannel('custom-item', { channelNumber: 1 });
			const reordered = await getTuner('/lineup.json', { authorization: basic(streamingKey) });
			const reorderedChannels = [{ ...channels[2], GuideNumber: '1' }, channels[0], channels[1]];
			expect(await reordered.json()).toEqual(reorderedChannels);

			const replacement = await regenerateRecoverableApiKey({
				keyId: streamingKeyId,
				userId: adminUserId,
				headers: new Headers({ cookie: harness.cookieHeader(sessionCookies) })
			});
			expect(replacement?.key).toBeTruthy();
			expect((await getTuner('/lineup.json', { authorization: basic(streamingKey) })).status).toBe(
				401
			);

			const rescan = await getTuner('/lineup.json', { authorization: basic(replacement!.key) });
			expect(await rescan.json()).toEqual(
				reorderedChannels.map((channel) => ({
					...channel,
					URL: channel.URL.replace(streamingKey, replacement!.key)
				}))
			);
			expect(await (await getTuner('/discover.json')).json()).toEqual(discover);
		} finally {
			await settings.setExternalUrl(null);
		}
	});
});

describe('hooks chain - multi-user readiness', () => {
	// The admin plugin's user endpoints read the request event internally,
	// so direct auth.api calls need the store wrapper.
	function storeStub() {
		return harness.makeEvent('POST', '/api/auth/admin/set-role').event;
	}

	it('blocks demoting the sole account', async () => {
		const sessionHeaders = new Headers({ cookie: harness.cookieHeader(sessionCookies) });

		await expect(
			harness.withStore(storeStub(), () =>
				harness.auth.api.setRole({
					body: { userId: adminUserId, role: 'user' },
					headers: sessionHeaders
				})
			)
		).rejects.toThrow(/only admin/);
	});

	it('admin-created second account gets a session that is NOT force-promoted', async () => {
		const sessionHeaders = new Headers({ cookie: harness.cookieHeader(sessionCookies) });
		await harness.withStore(storeStub(), () =>
			harness.auth.api.createUser({
				body: {
					email: 'viewer@hooks.test',
					password: 'viewer-password-123',
					name: 'Hook Viewer',
					role: 'user',
					data: { username: 'hookviewer' }
				},
				headers: sessionHeaders
			})
		);
		const rows = db.select().from(user).all();
		expect(rows.find((row) => row.username === 'hookviewer')?.role).toBe('user');

		// The viewer signs in through the full hook chain.
		const signIn = harness.makeEvent('POST', '/api/auth/sign-in/username', {
			headers: {
				'content-type': 'application/json',
				origin: 'http://localhost:5173'
			},
			body: JSON.stringify({ username: 'hookviewer', password: 'viewer-password-123' })
		});
		const signInResponse = await harness.callHandle(signIn.event);
		expect(signInResponse.status).toBe(200);
		viewerCookies = harness.extractCookies(signInResponse);

		// With two accounts, the bootstrap repair must leave the role alone -
		// checked on a viewer-allowlisted path (see the viewer gate describe).
		const apiRequest = harness.makeEvent('GET', '/api/system/status', {
			headers: { cookie: harness.cookieHeader(viewerCookies) }
		});
		const response = await harness.callHandle(apiRequest.event);
		expect(response.status).toBe(200);
		expect(apiRequest.event.locals.user?.username).toBe('hookviewer');
		expect(apiRequest.event.locals.user?.role).toBe('user');
	});
});

describe('hooks chain - viewer API gate', () => {
	it('lets a viewer session read allowlisted surfaces', async () => {
		for (const path of ['/api/system/status', '/api/discover', '/api/library/movies']) {
			const { event } = harness.makeEvent('GET', path, {
				headers: { cookie: harness.cookieHeader(viewerCookies) }
			});
			const response = await harness.callHandle(event);
			expect(response.status, path).toBe(200);
		}
	});

	it('answers a title in a library hidden from the viewer like one that is not there', async () => {
		const viewer = db.select().from(user).where(eq(user.username, 'hookviewer')).get()!;
		db.insert(libraries)
			.values({ id: 'lib-hidden', name: 'Hidden', slug: 'hidden', mediaType: 'movie' })
			.run();
		db.insert(movies)
			.values({ id: 'm-hidden', tmdbId: 990, title: 'Hidden', path: 'h', libraryId: 'lib-hidden' })
			.run();
		const open = (path: string, routeId: string, cookies: Record<string, string>) => {
			const { event } = harness.makeEvent('GET', path, {
				headers: { cookie: harness.cookieHeader(cookies) }
			});
			Object.assign(event, { route: { id: routeId }, params: { id: 'm-hidden' } });
			return harness.callHandle(event);
		};
		const api = ['/api/library/movies/m-hidden', '/api/library/movies/[id]'] as const;
		const page = ['/library/movie/m-hidden', '/library/movie/[id]'] as const;

		try {
			expect((await open(...api, viewerCookies)).status).toBe(200);

			db.insert(userHiddenLibraries)
				.values([
					{ userId: viewer.id, libraryId: 'lib-hidden' },
					{ userId: adminUserId, libraryId: 'lib-hidden' }
				])
				.run();

			const refused = await open(...api, viewerCookies);
			expect(refused.status).toBe(404);
			expect(await refused.json()).toMatchObject({ code: 'NOT_FOUND' });
			await expect(open(...page, viewerCookies)).rejects.toSatisfy(
				(error: unknown) => isHttpError(error) && error.status === 404
			);
			expect((await open(...api, sessionCookies)).status).toBe(200);
			expect((await open(...page, sessionCookies)).status).toBe(200);
		} finally {
			db.delete(movies).where(eq(movies.id, 'm-hidden')).run();
			db.delete(libraries).where(eq(libraries.id, 'lib-hidden')).run();
		}
	});

	it('lets a viewer negotiate playback and read playback capabilities', async () => {
		const caps = harness.makeEvent('GET', '/api/playback/capabilities', {
			headers: { cookie: harness.cookieHeader(viewerCookies) }
		});
		expect((await harness.callHandle(caps.event)).status).toBe(200);

		const start = harness.makeEvent('POST', '/api/playback/start', {
			headers: {
				cookie: harness.cookieHeader(viewerCookies),
				'content-type': 'application/json',
				origin: 'http://localhost:5173'
			},
			body: JSON.stringify({})
		});
		expect((await harness.callHandle(start.event)).status).toBe(200);

		// Session playlist/segments/sidecars are readable and stop is callable.
		const sessionFile = harness.makeEvent('GET', '/api/playback/session/pb_1/seg_00000.m4s', {
			headers: { cookie: harness.cookieHeader(viewerCookies) }
		});
		expect((await harness.callHandle(sessionFile.event)).status).toBe(200);

		const sessionStop = harness.makeEvent('POST', '/api/playback/session/pb_1/stop', {
			headers: {
				cookie: harness.cookieHeader(viewerCookies),
				'content-type': 'application/json',
				origin: 'http://localhost:5173'
			},
			body: JSON.stringify({})
		});
		expect((await harness.callHandle(sessionStop.event)).status).toBe(200);

		// Only the negotiation POST and the capabilities GET are allowlisted
		// outside the session paths (session routes check ownership themselves).
		const wrongMethod = harness.makeEvent('GET', '/api/playback/start', {
			headers: { cookie: harness.cookieHeader(viewerCookies) }
		});
		expect((await harness.callHandle(wrongMethod.event)).status).toBe(403);

		const sessionDelete = harness.makeEvent('DELETE', '/api/playback/session/pb_1/stop', {
			headers: { cookie: harness.cookieHeader(viewerCookies) }
		});
		expect((await harness.callHandle(sessionDelete.event)).status).toBe(403);
	});

	it('lets a viewer manage their own notification connections, not the instance ones', async () => {
		for (const [path, status] of [
			['/api/user/notifications/connections', 200],
			['/api/user/notifications/connections/nc_1/test', 200],
			['/api/user/notifications/test', 200],
			['/api/notifications/connections', 403],
			['/api/notifications/connections/nc_1/test', 403]
		] as const) {
			const { event } = harness.makeEvent('POST', path, {
				headers: {
					cookie: harness.cookieHeader(viewerCookies),
					'content-type': 'application/json',
					origin: 'http://localhost:5173'
				},
				body: JSON.stringify({})
			});
			expect((await harness.callHandle(event)).status, path).toBe(status);
		}
	});

	it('lets a viewer link and manage their own watchlists', async () => {
		for (const [method, path] of [
			['POST', '/api/user/watchlists/link'],
			['PUT', '/api/user/watchlists/link'],
			['PATCH', '/api/user/watchlists/w1'],
			['DELETE', '/api/user/watchlists/w1'],
			['POST', '/api/user/watchlists/w1/sync']
		] as const) {
			const { event } = harness.makeEvent(method, path, {
				headers: {
					cookie: harness.cookieHeader(viewerCookies),
					'content-type': 'application/json',
					origin: 'http://localhost:5173'
				},
				body: JSON.stringify({})
			});
			expect((await harness.callHandle(event)).status, `${method} ${path}`).toBe(200);
		}
	});

	it('lets a viewer report a problem and withdraw it, but not close it', async () => {
		for (const [method, path, status] of [
			['POST', '/api/problem-reports', 200],
			['DELETE', '/api/problem-reports/r1', 200],
			['PATCH', '/api/problem-reports/r1', 403]
		] as const) {
			const { event } = harness.makeEvent(method, path, {
				headers: {
					cookie: harness.cookieHeader(viewerCookies),
					'content-type': 'application/json',
					origin: 'http://localhost:5173'
				},
				body: JSON.stringify({})
			});
			expect((await harness.callHandle(event)).status, method).toBe(status);
		}
	});

	it('lets a viewer read the global language settings but not change them', async () => {
		const read = harness.makeEvent('GET', '/api/subtitles/language-settings', {
			headers: { cookie: harness.cookieHeader(viewerCookies) }
		});
		expect((await harness.callHandle(read.event)).status).toBe(200);

		const write = harness.makeEvent('PUT', '/api/subtitles/language-settings', {
			headers: {
				cookie: harness.cookieHeader(viewerCookies),
				'content-type': 'application/json',
				origin: 'http://localhost:5173'
			},
			body: JSON.stringify({ region: 'US' })
		});
		expect((await harness.callHandle(write.event)).status).toBe(403);
	});

	it('lets a viewer load cached TMDB images', async () => {
		// The cache answers with the image, or a redirect to TMDB when it
		// can't fetch it; either way the viewer gate must not refuse it.
		const { event } = harness.makeEvent('GET', '/api/images/tmdb/w342/poster.jpg', {
			headers: { cookie: harness.cookieHeader(viewerCookies) }
		});
		const response = await harness.callHandle(event);
		expect(response.status).not.toBe(403);
		expect(response.status).not.toBe(401);
	});

	it('lets a viewer load music cover art, read-only', async () => {
		const read = harness.makeEvent('GET', '/api/music/cover/release-group/abc/250', {
			headers: { cookie: harness.cookieHeader(viewerCookies) }
		});
		expect((await harness.callHandle(read.event)).status).toBe(200);

		// The cover cache is a read surface only: writes stay admin-only.
		for (const method of ['POST', 'DELETE'] as const) {
			const { event } = harness.makeEvent(method, '/api/music/cover/release-group/abc/250', {
				headers: {
					cookie: harness.cookieHeader(viewerCookies),
					'content-type': 'application/json',
					origin: 'http://localhost:5173'
				},
				body: JSON.stringify({})
			});
			expect((await harness.callHandle(event)).status, method).toBe(403);
		}
	});

	it('lets a viewer see music download status but not search or grab', async () => {
		const read = harness.makeEvent('GET', '/api/music/downloads?albumId=abc', {
			headers: { cookie: harness.cookieHeader(viewerCookies) }
		});
		expect((await harness.callHandle(read.event)).status).not.toBe(403);

		for (const path of [
			'/api/music/albums/abc/grab',
			'/api/music/albums/abc/search',
			'/api/music/albums/abc/auto-search',
			'/api/music/tracks/abc/search',
			'/api/music/artists/abc/releases'
		]) {
			const { event } = harness.makeEvent('POST', path, {
				headers: {
					cookie: harness.cookieHeader(viewerCookies),
					'content-type': 'application/json',
					origin: 'http://localhost:5173'
				},
				body: JSON.stringify({})
			});
			expect((await harness.callHandle(event)).status, path).toBe(403);
		}
	});

	it('lets a viewer set their own language', async () => {
		const { event } = harness.makeEvent('POST', '/api/user/language', {
			headers: {
				cookie: harness.cookieHeader(viewerCookies),
				'content-type': 'application/json',
				origin: 'http://localhost:5173'
			},
			body: JSON.stringify({ language: 'en' })
		});
		const response = await harness.callHandle(event);
		expect(response.status).toBe(200);
	});

	it('lets a viewer use self-service media-server linking', async () => {
		const read = harness.makeEvent('GET', '/api/user/media-server/link', {
			headers: { cookie: harness.cookieHeader(viewerCookies) }
		});
		expect((await harness.callHandle(read.event)).status).toBe(200);

		// Emby sign-in linking is self-scoped too (POST only).
		const embyLink = harness.makeEvent('POST', '/api/user/media-server/emby-link', {
			headers: {
				cookie: harness.cookieHeader(viewerCookies),
				'content-type': 'application/json',
				origin: 'http://localhost:5173'
			},
			body: JSON.stringify({ username: 'viewer', password: 'x' })
		});
		expect((await harness.callHandle(embyLink.event)).status).toBe(200);

		// But the admin per-user endpoint stays admin-only.
		const adminRoute = harness.makeEvent('GET', '/api/settings/users/someone/media-server-link', {
			headers: { cookie: harness.cookieHeader(viewerCookies) }
		});
		expect((await harness.callHandle(adminRoute.event)).status).toBe(403);
	});

	it('lets a viewer manage their own devices and playback contexts', async () => {
		const cases = [
			['GET', '/api/devices'],
			['PATCH', '/api/devices/dev-1'],
			['POST', '/api/devices/dev-1/sign-out'],
			['DELETE', '/api/devices/dev-1'],
			['GET', '/api/stream?device=device-key-1234'],
			['GET', '/api/time'],
			['GET', '/api/playbacks'],
			['POST', '/api/playbacks'],
			['GET', '/api/playbacks/pb-1'],
			['POST', '/api/playbacks/pb-1/intents'],
			['POST', '/api/playbacks/pb-1/renderer']
		] as const;
		for (const [method, path] of cases) {
			const { event } = harness.makeEvent(method, path, {
				headers: {
					cookie: harness.cookieHeader(viewerCookies),
					'content-type': 'application/json'
				},
				body: method === 'GET' ? undefined : JSON.stringify({})
			});
			const response = await harness.callHandle(event);
			expect(response.status, `${method} ${path}`).toBe(200);
		}
		// Wrong methods on the stream and clock stay admin-only.
		for (const [method, path] of [
			['POST', '/api/stream?device=device-key-1234'],
			['POST', '/api/time']
		] as const) {
			const { event } = harness.makeEvent(method, path, {
				headers: {
					cookie: harness.cookieHeader(viewerCookies),
					'content-type': 'application/json'
				},
				body: JSON.stringify({})
			});
			expect((await harness.callHandle(event)).status, `${method} ${path}`).toBe(403);
		}
		// But session writes outside the self-service path stay admin-only.
		const adminPath = harness.makeEvent('POST', '/api/auth/admin/list-user-sessions', {
			headers: {
				cookie: harness.cookieHeader(viewerCookies),
				'content-type': 'application/json',
				origin: 'http://localhost:5173'
			},
			body: JSON.stringify({ userId: 'someone-else' })
		});
		const adminResponse = await harness.callHandle(adminPath.event);
		expect(adminResponse.status).toBe(403);
	});

	it('blocks viewer sessions from admin API routes regardless of local guards', async () => {
		// Routes like /api/indexers (GET) and /api/subtitles/auto-search (POST)
		// carry no local role check of their own - the central gate is what
		// keeps them admin-only.
		const cases = [
			['GET', '/api/activity'],
			['GET', '/api/indexers'],
			['POST', '/api/subtitles/auto-search'],
			['POST', '/api/library/movies'],
			['POST', '/api/library/movies/abc/auto-search'],
			['PUT', '/api/settings/calendar-preferences']
		] as const;

		for (const [method, path] of cases) {
			const { event } = harness.makeEvent(method, path, {
				headers: {
					cookie: harness.cookieHeader(viewerCookies),
					'content-type': 'application/json',
					origin: 'http://localhost:5173'
				},
				body: method === 'GET' ? undefined : JSON.stringify({})
			});
			const response = await harness.callHandle(event);
			expect(response.status, `${method} ${path}`).toBe(403);
			const body = (await response.json()) as { code?: string };
			expect(body.code, `${method} ${path}`).toBe('FORBIDDEN');
		}
	});

	it('keeps viewers out of admin-only page sections, including data requests', async () => {
		// SvelteKit's data endpoint honours a client-supplied invalidation mask
		// that marks layout nodes "skip", so a layout-only guard never runs for
		// /settings/.../__data.json?x-sveltekit-invalidated=0001. The pipeline
		// gate must reject both the page and the data request.
		const paths = [
			'/settings/integrations/livetv',
			'/settings/integrations/livetv/__data.json?x-sveltekit-invalidated=0001',
			'/livetv/channels/__data.json?x-sveltekit-invalidated=0001'
		];
		for (const path of paths) {
			const { event } = harness.makeEvent('GET', path, {
				headers: { cookie: harness.cookieHeader(viewerCookies) }
			});
			await expect(harness.callHandle(event), path).rejects.toSatisfy((error: unknown) => {
				expect(isHttpError(error)).toBe(true);
				if (isHttpError(error)) expect(error.status).toBe(403);
				return true;
			});
		}

		// Admins still reach the same page and its data endpoint.
		for (const path of paths) {
			const { event } = harness.makeEvent('GET', path, {
				headers: { cookie: harness.cookieHeader(sessionCookies) }
			});
			expect((await harness.callHandle(event)).status, path).toBe(200);
		}
	});

	it('rejects cross-origin JSON writes even before a route runs', async () => {
		// The old guard only checked form content types; a sibling-subdomain page
		// (same-site, so SameSite=Lax cookies flow) could POST JSON or a bodyless
		// action. Origin is checked for every unsafe method now.
		const { event } = harness.makeEvent('POST', '/api/user/language', {
			headers: {
				cookie: harness.cookieHeader(viewerCookies),
				'content-type': 'application/json',
				origin: 'https://evil.example'
			},
			body: JSON.stringify({ language: 'en' })
		});
		const response = await harness.callHandle(event);
		expect(response.status).toBe(403);
	});

	it('does not let an encoded /api prefix bypass the admin gate', async () => {
		// SvelteKit matches routes on the decoded path, so `/%61pi/...` reaches
		// the same endpoint as `/api/...`. The gate compares event.url.pathname,
		// which keeps the escape - without decoding first, every viewer can
		// reach admin routes (and the tracker credentials they return).
		for (const path of ['/%61pi/indexers', '/%61pi/queue', '/%61pi/filesystem/browse']) {
			const { event } = harness.makeEvent('GET', path, {
				headers: { cookie: harness.cookieHeader(viewerCookies) }
			});
			const response = await harness.callHandle(event);
			expect(response.status, path).toBe(403);
			const body = (await response.json()) as { code?: string };
			expect(body.code, path).toBe('FORBIDDEN');
		}
	});

	it('leaves admin sessions unaffected', async () => {
		const { event } = harness.makeEvent('GET', '/api/activity', {
			headers: { cookie: harness.cookieHeader(sessionCookies) }
		});
		const response = await harness.callHandle(event);
		expect(response.status).toBe(200);
	});
});

describe('hooks chain - viewer gate: requests and notifications', () => {
	it('lets a viewer reach the request list and their notification feed', async () => {
		for (const path of ['/api/requests', '/api/user/notifications']) {
			const { event } = harness.makeEvent('GET', path, {
				headers: { cookie: harness.cookieHeader(viewerCookies) }
			});
			const response = await harness.callHandle(event);
			expect(response.status, path).toBe(200);
		}

		// Mark-read is the one notification write viewers own.
		const markRead = harness.makeEvent('POST', '/api/user/notifications/read', {
			headers: {
				cookie: harness.cookieHeader(viewerCookies),
				'content-type': 'application/json',
				origin: 'http://localhost:5173'
			},
			body: JSON.stringify({ ids: [] })
		});
		expect((await harness.callHandle(markRead.event)).status).toBe(200);
	});

	it('admits viewer request creation and deletion past the gate', async () => {
		// Any non-403 status proves the gate admitted the call; the route
		// contract itself is covered by the request route tests.
		const create = harness.makeEvent('POST', '/api/requests', {
			headers: {
				cookie: harness.cookieHeader(viewerCookies),
				'content-type': 'application/json',
				origin: 'http://localhost:5173'
			},
			body: JSON.stringify({ mediaType: 'movie', tmdbId: 99 })
		});
		const createResponse = await harness.callHandle(create.event);
		expect(createResponse.status).toBe(200);

		const remove = harness.makeEvent('DELETE', '/api/requests/does-not-exist', {
			headers: { cookie: harness.cookieHeader(viewerCookies) }
		});
		expect((await harness.callHandle(remove.event)).status).toBe(200);
	});

	it('keeps admin request mutations and the notifications write path admin-only', async () => {
		// POST under /api/requests/[id]/... falls through the allowlist to the
		// admin gate; the route's own requireAdmin never sees the call.
		const approve = harness.makeEvent('POST', '/api/requests/whatever/approve', {
			headers: {
				cookie: harness.cookieHeader(viewerCookies),
				'content-type': 'application/json',
				origin: 'http://localhost:5173'
			},
			body: JSON.stringify({})
		});
		const approveResponse = await harness.callHandle(approve.event);
		expect(approveResponse.status).toBe(403);
		const approveBody = (await approveResponse.json()) as { code?: string };
		expect(approveBody.code).toBe('FORBIDDEN');

		// POST on the notifications base is not part of the API (mark-read
		// carries the POST) - viewers 403 at the gate.
		const notifyPost = harness.makeEvent('POST', '/api/user/notifications', {
			headers: {
				cookie: harness.cookieHeader(viewerCookies),
				'content-type': 'application/json',
				origin: 'http://localhost:5173'
			},
			body: JSON.stringify({})
		});
		expect((await harness.callHandle(notifyPost.event)).status).toBe(403);
	});
});

describe('hooks chain - viewer gate hardening', () => {
	it('normalizes path tricks before matching the allowlist', async () => {
		const cases = [
			['GET', '//api/activity'],
			['GET', '/api/activity/'],
			['GET', '/api/library/movies%2f..%2f..%2factivity'],
			['GET', '/api/library%2Fmovies/../activity'],
			['POST', '/api/discover'],
			['DELETE', '/api/library/movies/abc'],
			['PUT', '/api/system/status'],
			['GET', '/api/images/tmdb/../../activity'],
			['GET', '/api/images/other/w342/poster.jpg']
		] as const;

		for (const [method, path] of cases) {
			const { event } = harness.makeEvent(method, path, {
				headers: { cookie: harness.cookieHeader(viewerCookies) }
			});
			const response = await harness.callHandle(event);
			expect(response.status, `${method} ${path}`).toBe(403);
		}
	});

	it('allows the trailing-slash form of allowlisted paths', async () => {
		const { event } = harness.makeEvent('GET', '/api/library/movies/', {
			headers: { cookie: harness.cookieHeader(viewerCookies) }
		});
		const response = await harness.callHandle(event);
		expect(response.status).toBe(200);
	});

	it('rejects viewer calls to the admin plugin endpoints through the real auth route', async () => {
		const { event } = harness.makeEvent('POST', '/api/auth/admin/create-user', {
			headers: {
				cookie: harness.cookieHeader(viewerCookies),
				'content-type': 'application/json',
				origin: 'http://localhost:5173'
			},
			body: JSON.stringify({
				email: 'escalation@test.local',
				password: 'escalation-password',
				name: 'Escalation Attempt'
			})
		});
		const response = await harness.callHandle(event);
		expect(response.status).toBe(403);
	});

	it('confines viewer-owned API keys to the viewer allowlist', async () => {
		// Even a viewer's full-access "main" key resolves to the viewer role,
		// so the central gate - not the key's permissions - decides access.
		const viewerId = db
			.select()
			.from(user)
			.all()
			.find((row) => row.username === 'hookviewer')!.id;
		const sessionHeaders = new Headers({ cookie: harness.cookieHeader(viewerCookies) });
		const keys = await ensureDefaultApiKeysForUser(viewerId, sessionHeaders);
		expect(keys.mainKey?.key).toMatch(/^cinephage_/);

		const blocked = harness.makeEvent('GET', '/api/indexers', {
			headers: { 'x-api-key': keys.mainKey!.key }
		});
		const blockedResponse = await harness.callHandle(blocked.event);
		expect(blockedResponse.status).toBe(403);

		const allowed = harness.makeEvent('GET', '/api/system/status', {
			headers: { 'x-api-key': keys.mainKey!.key }
		});
		const allowedResponse = await harness.callHandle(allowed.event);
		expect(allowedResponse.status).toBe(200);
	});

	it('lets a viewer read the live TV player surface and open/stop playback, but not admin live routes', async () => {
		for (const [method, path] of [
			['GET', '/api/livetv/player/info'],
			['GET', '/api/livetv/player/channels'],
			['GET', '/api/livetv/player/channels/item-1'],
			['GET', '/api/livetv/player/guide'],
			['POST', '/api/livetv/player/play'],
			['POST', '/api/livetv/player/stop']
		] as const) {
			const { event } = harness.makeEvent(method, path, {
				headers: {
					cookie: harness.cookieHeader(viewerCookies),
					'content-type': 'application/json'
				},
				body: method === 'POST' ? JSON.stringify({}) : undefined
			});
			const response = await harness.callHandle(event);
			expect(response.status, `${method} ${path}`).toBe(200);
		}

		const accounts = harness.makeEvent('GET', '/api/livetv/accounts', {
			headers: { cookie: harness.cookieHeader(viewerCookies) }
		});
		expect((await harness.callHandle(accounts.event)).status).toBe(403);

		const listPost = harness.makeEvent('POST', '/api/livetv/player/channels', {
			headers: {
				cookie: harness.cookieHeader(viewerCookies),
				'content-type': 'application/json'
			},
			body: JSON.stringify({})
		});
		expect((await harness.callHandle(listPost.event)).status).toBe(403);
	});

	it('accepts a signed play token on its own stream route only', async () => {
		const viewerRow = db
			.select()
			.from(user)
			.all()
			.find((row) => row.username === 'hookviewer')!;
		const accountId = 'play-token-account';
		db.insert(livetvAccounts)
			.values({ id: accountId, name: 'Play token test', providerType: 'm3u' })
			.run();
		db.insert(livetvChannels)
			.values([
				{
					id: 'play-chan-1',
					accountId,
					providerType: 'm3u',
					externalId: 'pc1',
					name: 'Play One'
				},
				{
					id: 'play-chan-2',
					accountId,
					providerType: 'm3u',
					externalId: 'pc2',
					name: 'Play Two'
				}
			])
			.run();
		db.insert(channelLineupItems)
			.values([
				{
					id: 'play-item-1',
					accountId,
					channelId: 'play-chan-1',
					position: 101,
					channelNumber: 99
				},
				{
					id: 'play-item-2',
					accountId,
					channelId: 'play-chan-2',
					position: 102,
					channelNumber: 100
				}
			])
			.run();

		const service = getPlaySessionService();
		const session = service.create({
			userId: viewerRow.id,
			lineupItemId: 'play-item-1',
			ttlMs: 60 * 60 * 1000
		});
		const { token } = mintLivePlayToken({
			userId: viewerRow.id,
			lineupItemId: 'play-item-1',
			sessionId: session.id
		});
		const encoded = encodeURIComponent(token);

		const ok = harness.makeEvent('GET', `/api/livetv/stream/play-item-1?token=${encoded}`);
		expect((await harness.callHandle(ok.event)).status).toBe(200);

		const okExt = harness.makeEvent('GET', `/api/livetv/stream/play-item-1.ts?token=${encoded}`);
		expect((await harness.callHandle(okExt.event)).status).toBe(200);

		const okSegment = harness.makeEvent(
			'GET',
			`/api/livetv/stream/play-item-1/segment.ts?url=https%3A%2F%2Fcdn.test%2Fseg.ts&token=${encoded}`
		);
		expect((await harness.callHandle(okSegment.event)).status).toBe(200);

		const noCredential = harness.makeEvent('GET', '/api/livetv/stream/play-item-1');
		expect((await harness.callHandle(noCredential.event)).status).toBe(401);

		const wrongChannel = harness.makeEvent(
			'GET',
			`/api/livetv/stream/play-item-2?token=${encoded}`
		);
		expect((await harness.callHandle(wrongChannel.event)).status).toBe(401);

		const bogus = harness.makeEvent('GET', '/api/livetv/stream/play-item-1?token=bogus');
		expect((await harness.callHandle(bogus.event)).status).toBe(401);

		service.stop(session.id, viewerRow.id);
		const afterStop = harness.makeEvent('GET', `/api/livetv/stream/play-item-1?token=${encoded}`);
		expect((await harness.callHandle(afterStop.event)).status).toBe(401);
	});

	it('a banned viewer loses their live session immediately', async () => {
		// Runs last: it invalidates the shared viewerCookies jar.
		const adminHeaders = new Headers({ cookie: harness.cookieHeader(sessionCookies) });
		const viewerRow = db
			.select()
			.from(user)
			.all()
			.find((row) => row.username === 'hookviewer')!;
		await harness.withStore(harness.makeEvent('POST', '/api/auth/admin/ban-user').event, () =>
			harness.auth.api.banUser({
				body: { userId: viewerRow.id, banReason: 'hooks ban test' },
				headers: adminHeaders
			})
		);

		// The replayed cookie no longer resolves to a session.
		const replay = harness.makeEvent('GET', '/api/system/status', {
			headers: { cookie: harness.cookieHeader(viewerCookies) }
		});
		const replayResponse = await harness.callHandle(replay.event);
		expect(replayResponse.status).toBe(401);

		// And the banned viewer cannot sign back in.
		const resigned = harness.makeEvent('POST', '/api/auth/sign-in/username', {
			headers: {
				'content-type': 'application/json',
				origin: 'http://localhost:5173'
			},
			body: JSON.stringify({ username: 'hookviewer', password: 'viewer-password-123' })
		});
		const resignedResponse = await harness.callHandle(resigned.event);
		expect(resignedResponse.status).toBe(403);
	});
});
