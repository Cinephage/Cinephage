/**
 * Password reset by email: when the mail server makes it available, who may get an email,
 * where the link points, and the throttles that stop the form flooding inboxes.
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
	findResetCandidate,
	isPasswordResetAvailable,
	resetPasswordResetThrottle,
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

const betterAuthUrl =
	'http://localhost:3000/api/auth/reset-password/tok?callbackURL=' +
	encodeURIComponent('https://cinephage.lan/login/reset');

beforeEach(async () => {
	clearTestDb(testDb);
	// clearTestDb leaves the settings table alone.
	await deleteMailServer();
	resetPasswordResetThrottle();
	sendSmtpEmail.mockClear();
	publicBaseUrl = null;
});

afterAll(() => {
	destroyTestDb(testDb);
});

describe('availability', () => {
	it('follows whether the system mail server is set', async () => {
		expect(await isPasswordResetAvailable()).toBe(false);

		await setMailServer();
		expect(await isPasswordResetAvailable()).toBe(true);

		await deleteMailServer();
		expect(await isPasswordResetAvailable()).toBe(false);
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
	it('prefers the configured External URL over the request origin', () => {
		expect(buildResetLink(betterAuthUrl, 'tok', 'https://cinephage.example')).toBe(
			'https://cinephage.example/login/reset?token=tok'
		);
	});

	it('falls back to the callback URL Better Auth carries', () => {
		expect(buildResetLink(betterAuthUrl, 'tok', null)).toBe(
			'https://cinephage.lan/login/reset?token=tok'
		);
	});

	it('refuses a missing or non-http callback', () => {
		expect(
			buildResetLink('http://x/api/auth/reset-password/tok?callbackURL=', 'tok', null)
		).toBeNull();
		expect(
			buildResetLink(
				`http://x/?callbackURL=${encodeURIComponent('javascript:alert(1)')}`,
				'tok',
				null
			)
		).toBeNull();
	});
});

describe('throttles', () => {
	it('allows five requests per client per window', () => {
		const now = 1_000_000;
		for (let i = 0; i < 5; i++) expect(allowResetRequest('ip', now)).toBe(true);
		expect(allowResetRequest('ip', now)).toBe(false);
		expect(allowResetRequest('other-ip', now)).toBe(true);
		expect(allowResetRequest('ip', now + 16 * 60 * 1000)).toBe(true);
	});

	it('sends at most one email per account every two minutes', () => {
		const now = 1_000_000;
		expect(claimAccountCooldown('u1', now)).toBe(true);
		expect(claimAccountCooldown('u1', now + 60_000)).toBe(false);
		expect(claimAccountCooldown('u1', now + 121_000)).toBe(true);
	});
});

describe('sendPasswordResetEmail', () => {
	const resetUser = {
		id: 'u1',
		email: 'alice@example.com',
		name: 'alice',
		username: 'alice',
		language: 'fr'
	};

	it('mails the reset link to the account, through the system mail server', async () => {
		await setMailServer();
		publicBaseUrl = 'https://cinephage.example';

		await sendPasswordResetEmail({ user: resetUser, url: betterAuthUrl, token: 'tok' });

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
		// 'fr' is not a shipped locale, so the email falls back to English.
		expect(options).toMatchObject({ lang: 'en', hideSettingsLink: true });
	});

	it('sends nothing without a mailer, for placeholders, banned users or during the cooldown', async () => {
		await sendPasswordResetEmail({ user: resetUser, url: betterAuthUrl, token: 'tok' });
		expect(sendSmtpEmail).not.toHaveBeenCalled();

		await setMailServer();
		resetPasswordResetThrottle();

		await sendPasswordResetEmail({
			user: { ...resetUser, id: 'u2', email: 'bob@srv.users.local' },
			url: betterAuthUrl,
			token: 'tok'
		});
		await sendPasswordResetEmail({
			user: { ...resetUser, id: 'u3', banned: true },
			url: betterAuthUrl,
			token: 'tok'
		});
		expect(sendSmtpEmail).not.toHaveBeenCalled();

		await sendPasswordResetEmail({ user: resetUser, url: betterAuthUrl, token: 'tok' });
		await sendPasswordResetEmail({ user: resetUser, url: betterAuthUrl, token: 'tok2' });
		expect(sendSmtpEmail).toHaveBeenCalledTimes(1);
	});
});
