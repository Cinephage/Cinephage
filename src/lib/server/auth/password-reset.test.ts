/**
 * Password reset by email: when it is available (a mail server and a configured
 * address), who may get an email, where the link points, and the throttles that
 * stop the form flooding inboxes.
 * The SMTP transport itself is stubbed; it has its own tests.
 */

import { describe, it, expect, afterAll, beforeEach, vi } from 'vitest';
import {
	createTestDb,
	destroyTestDb,
	clearTestDb,
	type TestDatabase
} from '../../../test/db-helper';

const testDb: TestDatabase = createTestDb();

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	}
}));

vi.mock('#lib/logging/index.js', () => {
	const logger = {
		info: vi.fn(),
		warn: vi.fn(),
		error: vi.fn(),
		debug: vi.fn(),
		child: vi.fn().mockReturnThis(),
		fatal: vi.fn(),
		trace: vi.fn()
	};
	return { createChildLogger: () => logger, logger };
});

const sendSmtpEmail = vi.fn().mockResolvedValue({ ok: true });
vi.mock('#lib/server/notifications/providers/smtp.js', async (importOriginal) => ({
	...(await importOriginal<object>()),
	sendSmtpEmail: (...args: unknown[]) => sendSmtpEmail(...args)
}));

let publicBaseUrl: string | null = null;
vi.mock('#lib/server/notifications/core/links.js', () => ({
	getPublicBaseUrl: async () => publicBaseUrl
}));

const {
	allowResetRequest,
	buildResetLink,
	claimAccountCooldown,
	deliverPasswordResetEmail,
	findResetCandidate,
	getResetBaseUrl,
	isPasswordResetAvailable,
	sendPasswordResetEmail
} = await import('./password-reset.js');
const { saveMailServer, deleteMailServer } = await import('#lib/server/settings/mail-server.js');
const { user } = await import('#lib/server/db/schema.js');

async function setMailServer() {
	await saveMailServer({
		host: 'smtp.example.com',
		port: 587,
		security: 'starttls',
		username: 'mailer',
		password: 'secret',
		from: 'Cinephage <cine@example.com>'
	});
}

function addUser(values: { id: string; username: string; email: string; banned?: number }) {
	const now = new Date().toISOString();
	testDb.db
		.insert(user)
		.values({ ...values, name: values.username, createdAt: now, updatedAt: now })
		.run();
}

// The throttles share the app's rate-limit store, so each test uses keys and
// account ids of its own instead of clearing it.
let seq = 0;
const unique = (prefix: string) => `${prefix}-${++seq}`;

const betterAuthUrl = 'http://localhost:3000/api/auth/reset-password/tok?callbackURL=';
const savedEnv = { BETTER_AUTH_URL: process.env.BETTER_AUTH_URL, ORIGIN: process.env.ORIGIN };

beforeEach(async () => {
	clearTestDb(testDb);
	// clearTestDb leaves the settings table alone.
	await deleteMailServer();
	sendSmtpEmail.mockClear();
	publicBaseUrl = null;
	delete process.env.BETTER_AUTH_URL;
	delete process.env.ORIGIN;
});

afterAll(() => {
	destroyTestDb(testDb);
	for (const [key, value] of Object.entries(savedEnv)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
});

describe('availability', () => {
	it('needs both the system mail server and a configured address', async () => {
		expect(await isPasswordResetAvailable()).toBe(false);

		await setMailServer();
		expect(await isPasswordResetAvailable()).toBe(false);

		publicBaseUrl = 'https://cinephage.example';
		expect(await isPasswordResetAvailable()).toBe(true);

		await deleteMailServer();
		expect(await isPasswordResetAvailable()).toBe(false);
	});
});

describe('getResetBaseUrl', () => {
	it('prefers the External URL', async () => {
		publicBaseUrl = 'https://cinephage.example';
		process.env.BETTER_AUTH_URL = 'https://other.example';
		expect(await getResetBaseUrl()).toBe('https://cinephage.example');
	});

	it('falls back to BETTER_AUTH_URL, then ORIGIN, set by the operator', async () => {
		process.env.ORIGIN = 'https://origin.example/';
		expect(await getResetBaseUrl()).toBe('https://origin.example');
		process.env.BETTER_AUTH_URL = 'https://auth.example';
		expect(await getResetBaseUrl()).toBe('https://auth.example');
	});

	it('ignores loopback and malformed values, and has nothing to offer otherwise', async () => {
		expect(await getResetBaseUrl()).toBeNull();
		process.env.BETTER_AUTH_URL = 'http://localhost:3000';
		process.env.ORIGIN = 'not a url';
		expect(await getResetBaseUrl()).toBeNull();
	});
});

describe('findResetCandidate', () => {
	it('matches a username or an email in any case', async () => {
		addUser({ id: 'u1', username: 'alice', email: 'Alice@Example.com' });

		expect((await findResetCandidate('ALICE'))?.id).toBe('u1');
		expect((await findResetCandidate(' alice@example.com '))?.id).toBe('u1');
		expect(await findResetCandidate('bob')).toBeNull();
	});

	it('skips banned accounts and placeholder addresses from external sign-ins', async () => {
		addUser({ id: 'u10', username: 'banned', email: 'banned@example.com', banned: 1 });
		addUser({ id: 'u11', username: 'plexuser', email: 'plexuser@my-plex.users.local' });

		expect(await findResetCandidate('banned')).toBeNull();
		expect(await findResetCandidate('plexuser')).toBeNull();
	});
});

describe('buildResetLink', () => {
	it('puts the token on the reset page under the configured address', () => {
		expect(buildResetLink('https://cinephage.example/', 'tok')).toBe(
			'https://cinephage.example/login/reset?token=tok'
		);
	});

	it('refuses a non-http base', () => {
		expect(buildResetLink('javascript:alert(1)', 'tok')).toBeNull();
		expect(buildResetLink('not a url', 'tok')).toBeNull();
	});
});

describe('throttles', () => {
	it('allows five requests per client per window', () => {
		const now = 1_000_000;
		const ip = unique('ip');
		for (let i = 0; i < 5; i++) expect(allowResetRequest(ip, now)).toBe(true);
		expect(allowResetRequest(ip, now)).toBe(false);
		expect(allowResetRequest(unique('ip'), now)).toBe(true);
		expect(allowResetRequest(ip, now + 16 * 60 * 1000)).toBe(true);
	});

	it('sends at most one email per account every two minutes', () => {
		const now = 1_000_000;
		const id = unique('acct');
		expect(claimAccountCooldown(id, now)).toBe(true);
		expect(claimAccountCooldown(id, now + 60_000)).toBe(false);
		expect(claimAccountCooldown(id, now + 121_000)).toBe(true);
	});
});

describe('deliverPasswordResetEmail', () => {
	const resetUser = (id: string, language = 'pt') => ({
		id,
		email: 'alice@example.com',
		name: 'alice',
		username: 'alice',
		language
	});

	it('mails the reset link to the account, through the system mail server', async () => {
		await setMailServer();
		publicBaseUrl = 'https://cinephage.example';

		await deliverPasswordResetEmail({
			user: resetUser(unique('u')),
			url: betterAuthUrl,
			token: 'tok'
		});

		expect(sendSmtpEmail).toHaveBeenCalledTimes(1);
		const [config, to, message, options] = sendSmtpEmail.mock.calls[0];
		expect(config).toMatchObject({
			host: 'smtp.example.com',
			username: 'mailer',
			password: 'secret'
		});
		expect(to).toBe('alice@example.com');
		expect(message.url).toBe('https://cinephage.example/login/reset?token=tok');
		expect(message.body).toContain('alice');
		// 'pt' is not a shipped locale, so the email falls back to English.
		expect(options).toMatchObject({ lang: 'en', hideSettingsLink: true });
	});

	it('writes to the account in its own language', async () => {
		await setMailServer();
		publicBaseUrl = 'https://cinephage.example';

		await deliverPasswordResetEmail({
			user: resetUser(unique('u'), 'fr'),
			url: betterAuthUrl,
			token: 'tok'
		});

		const [, , , options] = sendSmtpEmail.mock.calls[0];
		expect(options).toMatchObject({ lang: 'fr' });
	});

	it('sends nothing without a configured address, whatever the request claims', async () => {
		await setMailServer();
		const forged =
			'https://evil.example/api/auth/reset-password/tok?callbackURL=' +
			encodeURIComponent('https://evil.example/login/reset');

		await deliverPasswordResetEmail({ user: resetUser(unique('u')), url: forged, token: 'tok' });

		expect(sendSmtpEmail).not.toHaveBeenCalled();
	});

	it('sends nothing without a mailer, for placeholders, banned users or during the cooldown', async () => {
		publicBaseUrl = 'https://cinephage.example';
		const id = unique('u');
		await deliverPasswordResetEmail({ user: resetUser(id), url: betterAuthUrl, token: 'tok' });
		expect(sendSmtpEmail).not.toHaveBeenCalled();

		await setMailServer();

		await deliverPasswordResetEmail({
			user: { ...resetUser(unique('u')), email: 'bob@srv.users.local' },
			url: betterAuthUrl,
			token: 'tok'
		});
		await deliverPasswordResetEmail({
			user: { ...resetUser(unique('u')), banned: true },
			url: betterAuthUrl,
			token: 'tok'
		});
		expect(sendSmtpEmail).not.toHaveBeenCalled();

		// The attempt without a mailer did not use up the cooldown.
		await deliverPasswordResetEmail({ user: resetUser(id), url: betterAuthUrl, token: 'tok' });
		await deliverPasswordResetEmail({ user: resetUser(id), url: betterAuthUrl, token: 'tok2' });
		expect(sendSmtpEmail).toHaveBeenCalledTimes(1);
	});
});

describe('sendPasswordResetEmail (the Better Auth hook)', () => {
	it('returns before the email is sent', async () => {
		await setMailServer();
		publicBaseUrl = 'https://cinephage.example';
		let finish: (value: { ok: true }) => void = () => {};
		sendSmtpEmail.mockImplementationOnce(
			() => new Promise<{ ok: true }>((resolve) => (finish = resolve))
		);

		await sendPasswordResetEmail({
			user: { id: unique('u'), email: 'a@example.com' },
			url: '',
			token: 'tok'
		});
		await vi.waitFor(() => expect(sendSmtpEmail).toHaveBeenCalledTimes(1));

		// The hook already returned while the SMTP send is still pending.
		finish({ ok: true });
	});
});
