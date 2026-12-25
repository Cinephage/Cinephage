/**
 * Auth integration tests for /api/streaming/library/* and music track stream endpoints.
 *
 * These tests exercise the full authentication path:
 *   hooks.server.ts (API-key validation -> locals population) -> route handler
 *
 * They complement the isolated route tests (server.test.ts) which bypass auth
 * by injecting admin locals directly. Here we verify that:
 *   - A valid Media Streaming key (streaming: ['*']) is accepted
 *   - A valid Main API key (default: ['*']) is accepted via the fallback check
 *   - A signed-in session cookie (admin or viewer) is accepted with no key
 *   - A banned session is rejected (403)
 *   - A missing key + no session returns 401
 *   - An invalid / wrong-permission key returns 401, even with a session cookie
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
	createTestDb,
	destroyTestDb,
	clearTestDb,
	type TestDatabase
} from '../../../../test/db-helper';
import { rootFolders, movies, movieFiles } from '#lib/server/db/schema.js';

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

vi.mock('#lib/server/filesystem/path-guard.js', () => ({
	isPathInsideManagedRoot: vi.fn().mockResolvedValue(true)
}));

const STREAMING_KEY = 'cinephage_streaming_key';
const MAIN_KEY = 'cinephage_main_key';
const BAD_KEY = 'cinephage_bad_key';

const verifyApiKeyMock = vi.fn();
const getSessionMock = vi.fn();

vi.mock('#lib/server/auth/index.js', () => ({
	auth: {
		api: {
			getSession: getSessionMock,
			verifyApiKey: verifyApiKeyMock
		}
	},
	isSetupComplete: vi.fn().mockResolvedValue(true),
	repairCurrentUserAdminRole: vi.fn()
}));

vi.mock('#lib/server/auth/session-helpers.js', () => ({
	createSupportId: vi.fn(() => 'test-support-id'),
	setAuthenticatedLocals: vi.fn(
		(
			event: { locals: App.Locals },
			session: { user: App.Locals['user']; session: App.Locals['session'] },
			apiKey: string | null
		) => {
			event.locals.user = session.user;
			event.locals.session = session.session;
			event.locals.apiKey = apiKey;
			event.locals.apiKeyPermissions = null;
		}
	),
	clearAuthenticatedLocals: vi.fn(),
	// hooks.server.ts calls this unconditionally on every response (it decides
	// the Secure attribute per request, #720); these tests never set cookies, so
	// a pass-through is the correct fake.
	applyCookieSecurity: vi.fn((_event: unknown, response: Response) => response),
	shouldSecureCookies: vi.fn(() => false)
}));

vi.mock('#lib/server/services/initializer.js', () => ({
	ensureServicesInitialized: vi.fn().mockResolvedValue(undefined)
}));

vi.mock('#lib/server/services/shutdown.js', () => ({}));

vi.mock('#lib/server/rate-limit.js', () => ({
	// Must return null/undefined to signal "not rate limited"; a truthy value
	// is treated as a rate-limit Response and returned early.
	checkApiRateLimit: vi.fn().mockReturnValue(null),
	applyRateLimitHeaders: vi.fn((_, response) => response)
}));

vi.mock('#lib/server/security/headers.js', () => ({
	SECURITY_HEADERS: {},
	BASE_SECURITY_HEADERS: {}
}));

vi.mock('#lib/server/utils/origin.js', () => ({
	isTrustedRequestOrigin: vi.fn().mockReturnValue(true)
}));

vi.mock('#lib/server/hooks/error-handler.js', () => ({
	handleError: vi.fn()
}));

vi.mock('#lib/paraglide/server.js', () => ({
	paraglideMiddleware: vi.fn(
		(request: Request, resolve: (args: { request: Request; locale: string }) => unknown) =>
			resolve({ request, locale: 'en' })
	)
}));

vi.mock('$app/env', () => ({ building: false }));

vi.mock('#lib/auth/config.js', () => ({ AUTH_BASE_PATH: '/api/auth' }));

// sequence() normally requires the SvelteKit server async-local request store.
// Replace it with a simple sequential compose so handle() works outside the
// SvelteKit runtime.

type HandleFn = (input: {
	event: any;
	resolve: (e: any) => Promise<Response>;
}) => Promise<Response>;
vi.mock('@sveltejs/kit/hooks', () => ({
	sequence:
		(...handlers: HandleFn[]) =>
		(input: { event: any; resolve: (e: any) => Promise<Response> }) => {
			const run = (i: number, event: any): Promise<Response> => {
				if (i >= handlers.length) return input.resolve(event);
				return handlers[i]({ event, resolve: (e) => run(i + 1, e) });
			};
			return run(0, input.event);
		}
}));

const { handle } = await import('../../../../hooks.server');
const { GET, HEAD } = await import('./movie/[fileId]/+server');

const TEST_DIR = join(tmpdir(), `cinephage-auth-integration-test-${process.pid}`);
const TEST_FILE = 'auth-test.mkv';
const TEST_CONTENT = Buffer.from('auth integration test file content');
const FILE_ID = 'auth-mf-test-1';

beforeAll(() => {
	mkdirSync(TEST_DIR, { recursive: true });
	writeFileSync(join(TEST_DIR, TEST_FILE), TEST_CONTENT);
});

afterAll(() => {
	rmSync(TEST_DIR, { recursive: true, force: true });
	destroyTestDb(testDb);
});

const ADMIN_SESSION = {
	user: { id: 'u-admin', role: 'admin', banned: false, language: null },
	session: { id: 's-admin' }
};
const USER_SESSION = {
	user: { id: 'u-viewer', role: 'user', banned: false, language: null },
	session: { id: 's-viewer' }
};
const BANNED_SESSION = {
	user: { id: 'u-banned', role: 'user', banned: true, language: null },
	session: { id: 's-banned' }
};

beforeEach(async () => {
	clearTestDb(testDb);
	vi.clearAllMocks();

	getSessionMock.mockImplementation(async ({ headers }: { headers: Headers }) => {
		const cookie = headers.get('cookie');
		if (cookie === 'session=admin') return ADMIN_SESSION;
		if (cookie === 'session=user') return USER_SESSION;
		if (cookie === 'session=banned') return BANNED_SESSION;
		return null;
	});

	// Default: streaming key valid, main key valid, bad key invalid
	verifyApiKeyMock.mockImplementation(
		({ body }: { body: { key: string; permissions: object } }) => {
			const { key, permissions } = body;
			const wantsStreaming = 'streaming' in permissions;
			const wantsFull = 'default' in permissions;

			if (key === STREAMING_KEY && wantsStreaming) {
				return Promise.resolve({
					valid: true,
					key: { permissions: { streaming: ['*'] } }
				});
			}
			if (key === MAIN_KEY && wantsFull) {
				return Promise.resolve({
					valid: true,
					key: { permissions: { default: ['*'] } }
				});
			}
			// Main key fails streaming check: it uses { default: ['*'] }, not { streaming: ['*'] }
			if (key === MAIN_KEY && wantsStreaming) {
				return Promise.resolve({ valid: false, error: { message: 'KEY_NOT_FOUND' } });
			}
			return Promise.resolve({ valid: false, error: { message: 'invalid key' } });
		}
	);

	await testDb.db.insert(rootFolders).values({
		id: 'auth-rf-1',
		name: 'Movies',
		path: TEST_DIR,
		mediaType: 'movie'
	});
	await testDb.db.insert(movies).values({
		id: 'auth-movie-1',
		tmdbId: 99999,
		title: 'Auth Test Movie',
		path: '',
		rootFolderId: 'auth-rf-1'
	});
	await testDb.db.insert(movieFiles).values({
		id: FILE_ID,
		movieId: 'auth-movie-1',
		relativePath: TEST_FILE,
		size: TEST_CONTENT.length
	});
});

function makeEvent(
	method: string,
	apiKey: string | null,
	cookie?: string,
	path = `/api/streaming/library/movie/${FILE_ID}`
): Parameters<typeof handle>[0]['event'] {
	const headers = new Headers();
	if (apiKey) headers.set('x-api-key', apiKey);
	if (cookie) headers.set('cookie', cookie);

	const request = new Request(`http://localhost${path}`, {
		method,
		headers
	});

	return {
		request,
		url: new URL(request.url),
		params: { fileId: FILE_ID },
		locals: {} as App.Locals,
		platform: undefined,
		cookies: {
			get: () => undefined,
			getAll: () => [],
			set: () => {},
			delete: () => {},
			serialize: () => ''
		},
		fetch: globalThis.fetch,
		getClientAddress: () => '127.0.0.1',
		setHeaders: () => {},
		isDataRequest: false,
		isSubRequest: false,
		route: { id: '/api/streaming/library/movie/[fileId]' }
	} as any;
}

async function callViaHooks(
	method: string,
	apiKey: string | null,
	cookie?: string
): Promise<Response> {
	const event = makeEvent(method, apiKey, cookie);
	const handler = method === 'HEAD' ? HEAD : GET;

	return handle({
		event,
		resolve: async (evt) => handler(evt as any)
	});
}

describe('streaming library auth - Media Streaming API Key', () => {
	it('GET: accepts a valid streaming key and returns 200', async () => {
		const res = await callViaHooks('GET', STREAMING_KEY);
		expect(res.status).toBe(200);
		expect(res.headers.get('Accept-Ranges')).toBe('bytes');
	});

	it('HEAD: accepts a valid streaming key and returns 200', async () => {
		const res = await callViaHooks('HEAD', STREAMING_KEY);
		expect(res.status).toBe(200);
		expect(res.headers.get('Content-Length')).toBe(String(TEST_CONTENT.length));
	});
});

describe('streaming library auth - Main API Key', () => {
	it('GET: accepts the main key (full-access fallback) and returns 200', async () => {
		const res = await callViaHooks('GET', MAIN_KEY);
		expect(res.status).toBe(200);
	});

	it('HEAD: accepts the main key (full-access fallback) and returns 200', async () => {
		const res = await callViaHooks('HEAD', MAIN_KEY);
		expect(res.status).toBe(200);
	});

	it('verifyApiKey is called twice for the main key - streaming check then full-access fallback', async () => {
		await callViaHooks('GET', MAIN_KEY);
		expect(verifyApiKeyMock).toHaveBeenCalledTimes(2);
		const [first, second] = verifyApiKeyMock.mock.calls;
		expect(first[0].body.permissions).toHaveProperty('streaming');
		expect(second[0].body.permissions).toHaveProperty('default');
	});
});

describe('streaming library auth - rejected requests', () => {
	it('GET: returns 401 when no API key and no session are provided', async () => {
		const res = await callViaHooks('GET', null);
		expect(res.status).toBe(401);
	});

	it('HEAD: returns 401 when no API key and no session are provided', async () => {
		const res = await callViaHooks('HEAD', null);
		expect(res.status).toBe(401);
	});

	it('GET: returns 401 for an invalid key', async () => {
		const res = await callViaHooks('GET', BAD_KEY);
		expect(res.status).toBe(401);
	});

	it('GET: returns 401 for an invalid key even with a valid session cookie', async () => {
		const res = await callViaHooks('GET', BAD_KEY, 'session=admin');
		expect(res.status).toBe(401);
		expect(getSessionMock).not.toHaveBeenCalled();
	});
});

describe('streaming library auth - signed-in session cookie', () => {
	it('GET: accepts an admin session with no API key', async () => {
		const res = await callViaHooks('GET', null, 'session=admin');
		expect(res.status).toBe(200);
		expect(res.headers.get('Accept-Ranges')).toBe('bytes');
		expect(verifyApiKeyMock).not.toHaveBeenCalled();
	});

	it('HEAD: accepts an admin session with no API key', async () => {
		const res = await callViaHooks('HEAD', null, 'session=admin');
		expect(res.status).toBe(200);
		expect(res.headers.get('Content-Length')).toBe(String(TEST_CONTENT.length));
	});

	it('GET: accepts a non-admin viewer session with no API key', async () => {
		const res = await callViaHooks('GET', null, 'session=user');
		expect(res.status).toBe(200);
	});

	it('HEAD: accepts a non-admin viewer session with no API key', async () => {
		const res = await callViaHooks('HEAD', null, 'session=user');
		expect(res.status).toBe(200);
	});

	it('GET: rejects a banned session with 403', async () => {
		const res = await callViaHooks('GET', null, 'session=banned');
		expect(res.status).toBe(403);
	});

	it('GET: returns 401 for an unknown or expired session cookie', async () => {
		const res = await callViaHooks('GET', null, 'session=expired');
		expect(res.status).toBe(401);
	});
});

describe('streaming music track auth', () => {
	const PATH = '/api/streaming/music/track/auth-track-1/stream';

	// Only the hooks layer is under test here, so the route handler is stubbed.
	async function callTrack(
		method: string,
		apiKey: string | null,
		cookie?: string
	): Promise<Response> {
		const event = makeEvent(method, apiKey, cookie, PATH);
		return handle({ event, resolve: async () => new Response(null, { status: 200 }) });
	}

	it.each(['GET', 'HEAD'])('%s: accepts a viewer session with no API key', async (method) => {
		const res = await callTrack(method, null, 'session=user');
		expect(res.status).toBe(200);
		expect(verifyApiKeyMock).not.toHaveBeenCalled();
	});

	it('GET: still accepts a streaming key, as used by .strm files', async () => {
		const res = await callTrack('GET', STREAMING_KEY);
		expect(res.status).toBe(200);
	});

	it('GET: returns 401 with neither a key nor a session', async () => {
		const res = await callTrack('GET', null);
		expect(res.status).toBe(401);
	});

	it('GET: returns 401 for an invalid key even with a valid session cookie', async () => {
		const res = await callTrack('GET', BAD_KEY, 'session=admin');
		expect(res.status).toBe(401);
	});
});
