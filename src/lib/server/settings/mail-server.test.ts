/**
 * The System -> General mail server: stored encrypted, the password never
 * leaves the server, a blank password keeps the saved one, and bad input is
 * refused before anything is written.
 */

import { describe, it, expect, afterAll, beforeEach, vi } from 'vitest';
import { eq } from 'drizzle-orm';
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

const {
	MAIL_SERVER_SETTINGS_KEY,
	MailServerError,
	deleteMailServer,
	getMailServer,
	getMailServerPublic,
	isMailServerConfigured,
	saveMailServer
} = await import('./mail-server.js');
const { settings } = await import('#lib/server/db/schema.js');

const input = {
	host: 'smtp.example.com',
	port: 587,
	security: 'starttls' as const,
	username: 'mailer',
	password: 'hunter2-secret',
	from: 'Cinephage <cine@example.com>'
};

beforeEach(async () => {
	clearTestDb(testDb);
	// clearTestDb leaves the settings table alone.
	await deleteMailServer();
});

afterAll(() => {
	destroyTestDb(testDb);
});

describe('mail server settings', () => {
	it('starts unset', async () => {
		expect(await isMailServerConfigured()).toBe(false);
		expect(await getMailServer()).toBeNull();
		expect(await getMailServerPublic()).toMatchObject({ configured: false, passwordSet: false });
	});

	it('saves, encrypts the credentials at rest and never exposes the password', async () => {
		const saved = await saveMailServer(input);

		expect(saved).toMatchObject({ configured: true, passwordSet: true, host: 'smtp.example.com' });
		expect(saved).not.toHaveProperty('password');

		const row = testDb.db
			.select()
			.from(settings)
			.where(eq(settings.key, MAIL_SERVER_SETTINGS_KEY))
			.get();
		expect(row?.value).not.toContain('hunter2-secret');
		expect(row?.value).not.toContain('"mailer"');

		expect(await getMailServer()).toMatchObject({ password: 'hunter2-secret', username: 'mailer' });
	});

	it('keeps the saved password when the form leaves it blank', async () => {
		await saveMailServer(input);
		await saveMailServer({ ...input, port: '2525', password: '' });

		expect(await getMailServer()).toMatchObject({ port: 2525, password: 'hunter2-secret' });
	});

	it('refuses a missing host, a bad port or a bad sender', async () => {
		await expect(saveMailServer({ ...input, host: '' })).rejects.toBeInstanceOf(MailServerError);
		await expect(saveMailServer({ ...input, port: 70000 })).rejects.toBeInstanceOf(MailServerError);
		await expect(
			saveMailServer({ ...input, from: 'x@y.z\r\nBcc: evil@x.y' })
		).rejects.toBeInstanceOf(MailServerError);
		expect(await isMailServerConfigured()).toBe(false);
	});

	it('can be removed', async () => {
		await saveMailServer(input);
		await deleteMailServer();
		expect(await isMailServerConfigured()).toBe(false);
	});
});
