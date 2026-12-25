/**
 * Two-factor sign-in against the REAL Better Auth instance: what an
 * authenticator app computes has to be accepted, and a password alone must
 * never open a session once two-factor is on.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHmac } from 'node:crypto';
import { eq } from 'drizzle-orm';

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
const { db } = await import('#lib/server/db/index.js');
const { authRateLimits, twoFactor, user, verification } = await import('#lib/server/db/schema.js');
const { removeTwoFactor } = await import('./two-factor.js');
const { DELETE } =
	await import('../../../routes/api/settings/users/[userId]/two-factor/+server.js');

const PASSWORD = 'correct-horse-battery';
const SESSION_COOKIE = 'cinephage.session_token';

/** The code an app shows for a key, straight from RFC 6238. */
function appCode(key: string): string {
	const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
	const bits = [...key].map((char) => alphabet.indexOf(char).toString(2).padStart(5, '0')).join('');
	const secret = Buffer.from(bits.match(/.{8}/g)!.map((byte) => parseInt(byte, 2)));
	const counter = Buffer.alloc(8);
	counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000)));
	const hash = createHmac('sha1', secret).update(counter).digest();
	const value = hash.readUInt32BE(hash[19] & 15) & 0x7fffffff;
	return String(value % 1_000_000).padStart(6, '0');
}

async function post(path: string, body: unknown, cookies: Record<string, string> = {}) {
	const response = await harness.authRequest(path, {
		method: 'POST',
		body: JSON.stringify(body),
		headers: { cookie: harness.cookieHeader(cookies) }
	});
	const jar = { ...cookies, ...harness.extractCookies(response) };
	for (const [name, value] of Object.entries(jar)) if (!value) delete jar[name];
	return { status: response.status, body: (await response.json()) as any, cookies: jar };
}
const signIn = (cookies?: Record<string, string>) =>
	post('/sign-in/username', { username: 'owner', password: PASSWORD }, cookies);

let key = '';
let recoveryCodes: string[] = [];

beforeEach(() => db.delete(authRateLimits).run());
afterAll(() => harness.cleanup());

describe('two-factor sign-in', () => {
	it('is only on once the app gave a right code', async () => {
		await post('/sign-up/email', {
			email: 'owner@test.local',
			password: PASSWORD,
			name: 'Owner',
			username: 'owner'
		});
		const { cookies } = await signIn();
		expect(cookies[SESSION_COOKIE]).toBeTruthy();

		const refused = await post('/two-factor/enable', { password: 'wrong' }, cookies);
		expect(refused.body.code).toBe('INVALID_PASSWORD');
		const { body } = await post('/two-factor/enable', { password: PASSWORD }, cookies);
		key = new URL(body.totpURI).searchParams.get('secret')!;
		recoveryCodes = body.backupCodes;
		expect(body.totpURI).toContain('issuer=Cinephage');
		expect(recoveryCodes).toHaveLength(10);
		expect((await signIn()).cookies[SESSION_COOKIE]).toBeTruthy();

		db.delete(authRateLimits).run();
		const verified = await post('/two-factor/verify-totp', { code: appCode(key) }, cookies);
		expect(verified.status).toBe(200);
		expect(db.select().from(user).get()?.twoFactorEnabled).toBe(1);
		// Neither the key nor the codes can be read from the database.
		const stored = db.select().from(twoFactor).get()!;
		expect(stored.secret).not.toContain(key);
		expect(stored.backupCodes).not.toContain(recoveryCodes[0]);
	});

	it('opens no session with the password alone', async () => {
		const { body, cookies } = await signIn();
		expect(body).toMatchObject({ twoFactorRedirect: true, twoFactorMethods: ['totp'] });
		expect(cookies[SESSION_COOKIE]).toBeUndefined();

		const wrong = await post('/two-factor/verify-totp', { code: '000000' }, cookies);
		expect(wrong.body.code).toBe('INVALID_CODE');
		expect(wrong.cookies[SESSION_COOKIE]).toBeUndefined();
		const right = await post('/two-factor/verify-totp', { code: appCode(key) }, cookies);
		expect(right.cookies[SESSION_COOKIE]).toBeTruthy();
	});

	it('takes each recovery code once', async () => {
		const useCode = async () =>
			post('/two-factor/verify-backup-code', { code: recoveryCodes[0] }, (await signIn()).cookies);

		expect((await useCode()).cookies[SESSION_COOKIE]).toBeTruthy();
		expect((await useCode()).body.code).toBe('INVALID_BACKUP_CODE');
	});

	it('does not ask a trusted browser, until an admin removes two-factor', async () => {
		const { cookies } = await signIn();
		const trusted = await post(
			'/two-factor/verify-totp',
			{ code: appCode(key), trustDevice: true },
			cookies
		);
		delete trusted.cookies[SESSION_COOKIE];
		expect((await signIn(trusted.cookies)).cookies[SESSION_COOKIE]).toBeTruthy();

		const { id } = db.select().from(user).get()!;
		removeTwoFactor(id);

		expect(db.select().from(twoFactor).all()).toEqual([]);
		expect(
			db.select().from(verification).where(eq(verification.value, id)).all()
		).not.toContainEqual(
			expect.objectContaining({ identifier: expect.stringMatching(/^trust-device-/) })
		);
		db.delete(authRateLimits).run();
		expect((await signIn()).cookies[SESSION_COOKIE]).toBeTruthy();
	});
});

describe('DELETE /api/settings/users/[userId]/two-factor', () => {
	const call = (userId: string, locals: unknown) =>
		DELETE({ params: { userId }, locals } as unknown as Parameters<typeof DELETE>[0]);

	it('is for admins, and for someone else', async () => {
		const { id } = db.select().from(user).get()!;
		const admin = { user: { id: 'other-admin', role: 'admin' } };

		expect((await call(id, { user: { id: 'viewer', role: 'user' } })).status).toBe(403);
		await expect(call(id, { user: { id, role: 'admin' } })).rejects.toThrow('from your profile');
		await expect(call('gone', admin)).rejects.toThrow('not found');
		expect((await call(id, admin)).status).toBe(200);
	});
});
