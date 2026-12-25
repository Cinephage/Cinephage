/**
 * End-to-end tests for "Sign in with OpenID Connect" against the REAL Better
 * Auth instance (plugin wiring, the signed flow cookie, session cookies, the
 * user.create.before policy hook and the admin plugin's ban check). The
 * provider is a small fake behind the fetch boundary that serves discovery,
 * JWKS, a token endpoint issuing RS256-signed ID tokens, and userinfo.
 *
 * Test order matters: the first test bootstraps the admin, later tests build
 * on the accounts created before them.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { and, eq } from 'drizzle-orm';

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

const harness = await import('../../../test/auth-test-harness.js').then((m) =>
	m.createAuthTestHarness({ withHooks: false })
);
const { db, sqlite } = await import('#lib/server/db/index.js');
const { user, account, session, authRateLimits } = await import('#lib/server/db/schema.js');
const { saveOidcConfig } = await import('./oidc-config.js');
const { resetOidcDiscoveryCache } = await import('./oidc-client.js');

// ---------------------------------------------------------------------------
// Fake OpenID provider
// ---------------------------------------------------------------------------

const ISSUER = 'https://idp.test';
const CLIENT_ID = 'cinephage-client';
const CLIENT_SECRET = 'cinephage-secret';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'test-key', alg: 'RS256', use: 'sig' };

interface Profile {
	sub: string;
	preferred_username?: string;
	email?: string;
	email_verified?: boolean;
	picture?: string;
	groups?: string[];
}

const issuedCodes = new Map<string, { profile: Profile; nonce: string; challenge: string }>();
const accessTokens = new Map<string, Profile>();

const b64url = (input: Buffer | string) => Buffer.from(input).toString('base64url');

function signIdToken(claims: Record<string, unknown>): string {
	const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: 'test-key' }));
	const payload = b64url(JSON.stringify(claims));
	const signature = sign('sha256', Buffer.from(`${header}.${payload}`), privateKey);
	return `${header}.${payload}.${signature.toString('base64url')}`;
}

const realFetch = globalThis.fetch;
vi.stubGlobal(
	'fetch',
	vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = String(input instanceof Request ? input.url : input);
		if (url === `${ISSUER}/.well-known/openid-configuration`) {
			return Response.json({
				issuer: ISSUER,
				authorization_endpoint: `${ISSUER}/authorize`,
				token_endpoint: `${ISSUER}/token`,
				userinfo_endpoint: `${ISSUER}/userinfo`,
				jwks_uri: `${ISSUER}/jwks`,
				response_types_supported: ['code'],
				subject_types_supported: ['public'],
				id_token_signing_alg_values_supported: ['RS256'],
				code_challenge_methods_supported: ['S256']
			});
		}
		if (url === `${ISSUER}/jwks`) {
			return Response.json({ keys: [jwk] });
		}
		if (url === `${ISSUER}/token`) {
			const body = new URLSearchParams(String(init?.body ?? ''));
			const grant = issuedCodes.get(body.get('code') ?? '');
			issuedCodes.delete(body.get('code') ?? '');
			const verifier = body.get('code_verifier') ?? '';
			const challenge = createHash('sha256').update(verifier).digest('base64url');
			if (!grant || grant.challenge !== challenge || body.get('client_secret') !== CLIENT_SECRET) {
				return Response.json({ error: 'invalid_grant' }, { status: 400 });
			}
			const accessToken = b64url(randomBytes(16));
			accessTokens.set(accessToken, grant.profile);
			const now = Math.floor(Date.now() / 1000);
			const { groups: _groups, picture: _picture, ...idClaims } = grant.profile;
			return Response.json({
				access_token: accessToken,
				token_type: 'Bearer',
				expires_in: 300,
				// Like many providers, groups and picture only come from userinfo.
				id_token: signIdToken({
					...idClaims,
					iss: ISSUER,
					aud: CLIENT_ID,
					iat: now,
					exp: now + 300,
					nonce: grant.nonce
				})
			});
		}
		if (url === `${ISSUER}/userinfo`) {
			const token = new Headers(init?.headers).get('authorization')?.replace(/^Bearer /i, '');
			const found = token ? accessTokens.get(token) : undefined;
			return found ? Response.json(found) : new Response('', { status: 401 });
		}
		if (url.startsWith('http://localhost')) {
			return realFetch(input, init);
		}
		throw new Error(`unexpected fetch ${url}`);
	})
);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

type Jar = Record<string, string>;

async function get(path: string, jar: Jar = {}): Promise<Response> {
	return harness.authRequest(path, {
		method: 'GET',
		headers: Object.keys(jar).length ? { cookie: harness.cookieHeader(jar) } : {}
	});
}

/** Runs authorize -> provider approval -> callback. Returns the final redirect and cookies. */
async function ssoRoundTrip(
	who: Profile,
	options: { jar?: Jar; mode?: 'link'; rememberMe?: boolean; tamperState?: boolean } = {}
): Promise<{ location: string; jar: Jar }> {
	const jar: Jar = { ...options.jar };
	const query = new URLSearchParams();
	if (options.mode) query.set('mode', options.mode);
	if (options.rememberMe) query.set('rememberMe', '1');

	const authorize = await get(`/oidc/authorize?${query}`, jar);
	expect(authorize.status).toBe(302);
	const location = authorize.headers.get('location')!;
	if (!location.startsWith(`${ISSUER}/authorize`)) return { location, jar };
	Object.assign(jar, harness.extractCookies(authorize));

	const request = new URL(location);
	const code = b64url(randomBytes(16));
	issuedCodes.set(code, {
		profile: who,
		nonce: request.searchParams.get('nonce')!,
		challenge: request.searchParams.get('code_challenge')!
	});
	const state = options.tamperState ? 'not-the-state' : request.searchParams.get('state')!;

	const callback = await get(
		`/oidc/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`,
		jar
	);
	expect(callback.status).toBe(302);
	Object.assign(jar, harness.extractCookies(callback));
	return { location: callback.headers.get('location')!, jar };
}

function userRow(username: string) {
	return db
		.select()
		.from(user)
		.all()
		.find((row) => row.username === username);
}

function oidcAccounts(userId: string) {
	return db
		.select()
		.from(account)
		.where(and(eq(account.userId, userId), eq(account.providerId, 'oidc')))
		.all();
}

const hasSessionCookie = (jar: Jar) =>
	Object.entries(jar).some(([name, value]) => name.includes('session_token') && value !== '');

async function configure(overrides: Partial<Parameters<typeof saveOidcConfig>[0]> = {}) {
	await saveOidcConfig({
		enabled: true,
		issuerUrl: ISSUER,
		clientId: CLIENT_ID,
		clientSecret: CLIENT_SECRET,
		buttonLabel: 'Test IdP',
		newUserSignIn: false,
		linkByVerifiedEmail: false,
		groupsClaim: 'groups',
		roleMappings: [
			{ group: 'admin', role: 'admin' },
			{ group: 'cinner', role: 'user' }
		],
		syncRole: true,
		hidePasswordForm: false,
		...overrides
	});
	resetOidcDiscoveryCache();
}

const ALICE: Profile = {
	sub: 'alice-sub',
	preferred_username: 'alice',
	email: 'alice@example.com',
	email_verified: false,
	picture: 'https://idp.test/avatars/alice.jpg',
	groups: ['cinner']
};

beforeEach(() => {
	db.delete(authRateLimits).run();
});

afterAll(() => {
	vi.unstubAllGlobals();
	harness.cleanup();
});

// ---------------------------------------------------------------------------

describe('Sign in with OpenID Connect (real Better Auth instance)', () => {
	let adminJar: Jar = {};

	it('is unavailable until setup is complete and SSO is configured', async () => {
		const before = await ssoRoundTrip(ALICE);
		expect(before.location).toBe('/login?oidc_error=IDENTITY_UNAVAILABLE');

		const signUp = await harness.authRequest('/sign-up/email', {
			method: 'POST',
			body: JSON.stringify({
				email: 'admin@test.local',
				password: 'correct-horse-battery',
				name: 'Admin',
				username: 'admin'
			})
		});
		expect(signUp.status).toBe(200);
		adminJar = harness.extractCookies(signUp);

		// Configured but switched off: still unavailable.
		await configure({ enabled: false });
		expect((await ssoRoundTrip(ALICE)).location).toBe('/login?oidc_error=IDENTITY_UNAVAILABLE');

		await configure();
	});

	it('redirects to the provider with PKCE, state and nonce', async () => {
		const response = await get('/oidc/authorize');
		const url = new URL(response.headers.get('location')!);
		expect(url.origin + url.pathname).toBe(`${ISSUER}/authorize`);
		expect(url.searchParams.get('client_id')).toBe(CLIENT_ID);
		expect(url.searchParams.get('code_challenge_method')).toBe('S256');
		expect(url.searchParams.get('scope')).toBe('openid profile email');
		expect(url.searchParams.get('redirect_uri')).toMatch(/\/api\/auth\/oidc\/callback$/);
		expect(url.searchParams.get('state')).toBeTruthy();
		expect(url.searchParams.get('nonce')).toBeTruthy();
		// The flow secrets travel in a signed, http-only cookie.
		expect(response.headers.get('set-cookie')).toMatch(/oidc_flow=.*HttpOnly/i);
	});

	it('treats a callback without the flow cookie as expired', async () => {
		const response = await get('/oidc/callback?code=x&state=y');
		expect(response.headers.get('location')).toBe('/login?oidc_error=IDENTITY_EXPIRED');
	});

	it('tells a refusal at the provider apart from a provider error', async () => {
		for (const [error, expected] of [
			['access_denied', 'IDENTITY_DENIED'],
			['invalid_request', 'IDENTITY_PROVIDER_ERROR']
		]) {
			const authorize = await get('/oidc/authorize');
			const jar = harness.extractCookies(authorize);
			const state = new URL(authorize.headers.get('location')!).searchParams.get('state')!;
			const callback = await get(`/oidc/callback?error=${error}&state=${state}`, jar);
			expect(callback.headers.get('location')).toBe(`/login?oidc_error=${expected}`);
		}
	});

	it('rejects a callback whose state does not match', async () => {
		const result = await ssoRoundTrip(ALICE, { tamperState: true });
		expect(result.location).toBe('/login?oidc_error=IDENTITY_PROVIDER_ERROR');
		expect(hasSessionCookie(result.jar)).toBe(false);
	});

	it('refuses an unknown user while new-user sign-in is off', async () => {
		const result = await ssoRoundTrip(ALICE);
		expect(result.location).toBe('/login?oidc_error=IDENTITY_NOT_LINKED');
		expect(userRow('alice')).toBeUndefined();
	});

	it('refuses someone in no mapped group', async () => {
		await configure({ newUserSignIn: true });
		const result = await ssoRoundTrip({ ...ALICE, groups: ['everyone'] });
		expect(result.location).toBe('/login?oidc_error=IDENTITY_NO_ACCESS');
		expect(userRow('alice')).toBeUndefined();
	});

	it('never links to an existing local account by username', async () => {
		const result = await ssoRoundTrip({
			sub: 'impostor-sub',
			preferred_username: 'admin',
			email: 'admin@test.local',
			email_verified: true,
			groups: ['admin']
		});
		expect(result.location).toBe('/login?oidc_error=IDENTITY_LINK_REQUIRED');
		expect(oidcAccounts(userRow('admin')!.id)).toHaveLength(0);
	});

	it('creates a user-role account and signs in when new-user sign-in is on', async () => {
		const result = await ssoRoundTrip(ALICE);
		expect(result.location).toBe('/');
		expect(hasSessionCookie(result.jar)).toBe(true);

		const alice = userRow('alice');
		// The email claim was unverified, so it isn't used as the account email.
		expect(alice).toMatchObject({
			role: 'user',
			email: 'alice@oidc.users.local',
			image: ALICE.picture
		});
		expect(oidcAccounts(alice!.id)).toMatchObject([{ accountId: 'alice-sub' }]);

		// No password: password sign-in is refused.
		const { hasLocalPassword } = await import('#lib/server/auth/local-login.js');
		expect(await hasLocalPassword(alice!.id)).toBe(false);
	});

	it('signs a linked account back in without creating another one', async () => {
		const before = db.select().from(user).all().length;
		const result = await ssoRoundTrip(ALICE);
		expect(result.location).toBe('/');
		expect(db.select().from(user).all().length).toBe(before);
	});

	it('promotes and demotes with the groups, revoking older sessions', async () => {
		const promoted = await ssoRoundTrip({ ...ALICE, groups: ['cinner', 'admin'] });
		expect(promoted.location).toBe('/');
		const alice = userRow('alice')!;
		expect(alice.role).toBe('admin');
		// The role change revoked older sessions; only the new one remains.
		expect(db.select().from(session).where(eq(session.userId, alice.id)).all()).toHaveLength(1);

		const demoted = await ssoRoundTrip(ALICE);
		expect(demoted.location).toBe('/');
		expect(userRow('alice')!.role).toBe('user');
	});

	it('leaves the role alone when role sync is off', async () => {
		await configure({ newUserSignIn: true, syncRole: false });
		await ssoRoundTrip({ ...ALICE, groups: ['admin'] });
		expect(userRow('alice')!.role).toBe('user');
		await configure({ newUserSignIn: true });
	});

	it('refuses a linked account once it leaves every allowed group, without deleting it', async () => {
		const result = await ssoRoundTrip({ ...ALICE, groups: [] });
		expect(result.location).toBe('/login?oidc_error=IDENTITY_NO_ACCESS');
		expect(userRow('alice')).toBeDefined();
	});

	it('links SSO to a signed-in local account from the profile', async () => {
		const ADMIN_SSO: Profile = {
			sub: 'admin-sub',
			preferred_username: 'admin',
			groups: ['admin']
		};
		const linked = await ssoRoundTrip(ADMIN_SSO, { jar: adminJar, mode: 'link' });
		expect(linked.location).toBe('/profile?oidc=linked');
		const admin = userRow('admin')!;
		expect(oidcAccounts(admin.id)).toMatchObject([{ accountId: 'admin-sub' }]);

		// The same provider account can't be linked to a second user.
		const elsewhere = await ssoRoundTrip(ALICE, { jar: adminJar, mode: 'link' });
		expect(elsewhere.location).toBe('/profile?oidc_error=IDENTITY_LINKED_ELSEWHERE');

		// Now SSO signs straight in as the local admin.
		const signIn = await ssoRoundTrip(ADMIN_SSO);
		expect(signIn.location).toBe('/');
	});

	it('requires a session to start linking', async () => {
		const response = await get('/oidc/authorize?mode=link');
		expect(response.headers.get('location')).toBe('/login');
	});

	it('never demotes the only admin', async () => {
		// alice is a plain user, so admin is the only admin.
		const result = await ssoRoundTrip({ sub: 'admin-sub', groups: ['cinner'] });
		expect(result.location).toBe('/');
		expect(userRow('admin')!.role).toBe('admin');
	});

	it('does not overwrite a self-uploaded avatar', async () => {
		const alice = userRow('alice')!;
		db.update(user)
			.set({ image: `/api/user/avatar/${alice.id}` })
			.where(eq(user.id, alice.id))
			.run();
		await ssoRoundTrip({ ...ALICE, picture: 'https://idp.test/avatars/new.jpg' });
		expect(userRow('alice')!.image).toBe(`/api/user/avatar/${alice.id}`);
	});

	it('refuses a banned account', async () => {
		// Raw SQL: the auth tables store booleans as integers.
		sqlite.prepare(`UPDATE "user" SET banned = 1 WHERE username = ?`).run('alice');
		const result = await ssoRoundTrip(ALICE);
		expect(result.location).toBe('/login?oidc_error=IDENTITY_BANNED');
		expect(hasSessionCookie(result.jar)).toBe(false);
		sqlite.prepare(`UPDATE "user" SET banned = 0 WHERE username = ?`).run('alice');
	});

	it('only unlinks when the account keeps another way to sign in', async () => {
		const alice = await ssoRoundTrip(ALICE);
		const refused = await harness.authRequest('/oidc/unlink', {
			method: 'POST',
			body: '{}',
			headers: { cookie: harness.cookieHeader(alice.jar) }
		});
		expect(refused.status).toBe(409);
		expect(oidcAccounts(userRow('alice')!.id)).toHaveLength(1);

		const unlinked = await harness.authRequest('/oidc/unlink', {
			method: 'POST',
			body: '{}',
			headers: { cookie: harness.cookieHeader(adminJar) }
		});
		expect(unlinked.status).toBe(200);
		expect(oidcAccounts(userRow('admin')!.id)).toHaveLength(0);
	});

	it('links an existing account by verified email only when the admin opts in', async () => {
		const now = new Date().toISOString();
		const insertLocal = (id: string, username: string, email: string) =>
			db
				.insert(user)
				.values({
					id,
					name: username,
					username,
					email,
					role: 'user',
					createdAt: now,
					updatedAt: now
				})
				.run();
		insertLocal('carol-id', 'carol', 'Carol@Example.com');
		insertLocal('dave-id', 'dave', 'dave@plex.users.local');

		const CAROL: Profile = {
			sub: 'carol-sub',
			preferred_username: 'carolsso',
			email: 'carol@example.com',
			email_verified: true,
			groups: ['cinner']
		};

		// Off by default: the email is never used to match.
		await configure();
		expect((await ssoRoundTrip(CAROL)).location).toBe('/login?oidc_error=IDENTITY_NOT_LINKED');
		expect(oidcAccounts('carol-id')).toHaveLength(0);

		await configure({ linkByVerifiedEmail: true });

		// An unverified address is not trusted.
		const unverified = await ssoRoundTrip({ ...CAROL, email_verified: false });
		expect(unverified.location).toBe('/login?oidc_error=IDENTITY_NOT_LINKED');

		// A placeholder address can't be claimed, even "verified".
		const placeholder = await ssoRoundTrip({
			sub: 'dave-impostor',
			preferred_username: 'daveimp',
			email: 'dave@plex.users.local',
			email_verified: true,
			groups: ['cinner']
		});
		expect(placeholder.location).toBe('/login?oidc_error=IDENTITY_NOT_LINKED');
		expect(oidcAccounts('dave-id')).toHaveLength(0);

		// Verified, case-insensitive match: signs in as carol and links her.
		const before = db.select().from(user).all().length;
		const linked = await ssoRoundTrip(CAROL);
		expect(linked.location).toBe('/');
		expect(hasSessionCookie(linked.jar)).toBe(true);
		expect(oidcAccounts('carol-id')).toMatchObject([{ accountId: 'carol-sub' }]);
		expect(db.select().from(user).all().length).toBe(before);

		// A second provider identity can't take over an account that is already linked.
		const other = await ssoRoundTrip({ ...CAROL, sub: 'carol-other-sub' });
		expect(other.location).toBe('/login?oidc_error=IDENTITY_NOT_LINKED');
		expect(oidcAccounts('carol-id')).toMatchObject([{ accountId: 'carol-sub' }]);

		await configure({ newUserSignIn: true });
	});

	it('does not demote an admin while no group maps to admin', async () => {
		// Two admins, so the only-admin guard is not what keeps carol's role.
		sqlite.prepare(`UPDATE "user" SET role = 'admin' WHERE id = ?`).run('carol-id');
		const CAROL_SSO: Profile = { sub: 'carol-sub', groups: ['cinner'] };

		// No mapping at all, then only `user` rows: neither can express
		// admin, so syncing would demote every admin who signs in.
		for (const roleMappings of [[], [{ group: 'cinner', role: 'user' as const }]]) {
			await configure({ newUserSignIn: true, roleMappings });
			const result = await ssoRoundTrip(CAROL_SSO);
			expect(result.location).toBe('/');
			expect(userRow('carol')!.role).toBe('admin');
		}

		// Once a group maps to admin, the groups decide again.
		await configure({ newUserSignIn: true });
		await ssoRoundTrip(CAROL_SSO);
		expect(userRow('carol')!.role).toBe('user');
	});

	it('keeps public sign-up closed (the provisioning bypass does not leak)', async () => {
		const intruder = {
			email: 'intruder@test.local',
			password: 'correct-horse-battery',
			name: 'Intruder',
			username: 'intruder'
		};
		const response = await harness.authRequest('/sign-up/email', {
			method: 'POST',
			body: JSON.stringify(intruder)
		});
		expect(response.status).toBe(403);

		// A role can't be smuggled in as sign-up input either.
		const withRole = await harness.authRequest('/sign-up/email', {
			method: 'POST',
			body: JSON.stringify({ ...intruder, role: 'admin' })
		});
		expect(withRole.status).toBe(400);
		expect(userRow('intruder')).toBeUndefined();
	});
});
