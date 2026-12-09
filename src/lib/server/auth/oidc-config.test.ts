/**
 * The refusals in saveOidcConfig, and the question behind the second one:
 * can any admin still sign in without single sign-on?
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as schema from '#lib/server/db/schema.js';
import { createTestDb, type TestDatabase } from '../../../test/db-helper.js';
import { hasAdminWithLocalPassword } from './local-login.js';
import {
	OidcSettingsError,
	getOidcPublicConfig,
	oidcPolicyUpdateSchema,
	saveOidcConfig,
	type OidcConfigUpdate
} from './oidc-config.js';

const testDb: TestDatabase = createTestDb();

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	},
	get sqlite() {
		return testDb.sqlite;
	}
}));

const now = '2026-01-01T00:00:00.000Z';

function seedUser(id: string, username: string, role: 'admin' | 'user') {
	testDb.db
		.insert(schema.user)
		.values({
			id,
			name: username,
			email: `${username}@test.local`,
			username,
			displayUsername: username,
			role,
			createdAt: now,
			updatedAt: now
		})
		.run();
}

function seedPassword(userId: string) {
	testDb.db
		.insert(schema.account)
		.values({
			id: `credential-${userId}`,
			userId,
			accountId: userId,
			providerId: 'credential',
			password: 'hashed-not-a-real-password',
			createdAt: now,
			updatedAt: now
		})
		.run();
}

/** An account that only knows how to sign in at a provider. */
function seedProviderLink(userId: string) {
	testDb.db
		.insert(schema.account)
		.values({
			id: `oidc-${userId}`,
			userId,
			accountId: `sub-${userId}`,
			providerId: 'oidc',
			createdAt: now,
			updatedAt: now
		})
		.run();
}

const base: OidcConfigUpdate = {
	enabled: false,
	newUserSignIn: false,
	groupsClaim: 'groups',
	roleMappings: [],
	syncRole: true,
	hidePasswordForm: false,
	issuerUrl: 'https://idp.test',
	clientId: 'cinephage',
	clientSecret: 'client-secret',
	buttonLabel: 'IdP'
};

async function refusal(promise: Promise<unknown>): Promise<string> {
	try {
		await promise;
	} catch (error) {
		expect(error).toBeInstanceOf(OidcSettingsError);
		return (error as OidcSettingsError).code;
	}
	throw new Error('expected the save to be refused');
}

beforeEach(() => {
	testDb.db.delete(schema.account).run();
	testDb.db.delete(schema.settings).run();
	testDb.db.delete(schema.user).run();
});

describe('saveOidcConfig', () => {
	it('refuses to enable single sign-on with nothing to connect to', async () => {
		expect(
			await refusal(saveOidcConfig({ ...base, enabled: true, issuerUrl: '', clientId: '' }))
		).toBe('incomplete');
		expect((await getOidcPublicConfig()).enabled).toBe(false);
	});

	it('enables single sign-on once an issuer and client id are set', async () => {
		await saveOidcConfig({ ...base, enabled: true });
		expect((await getOidcPublicConfig()).enabled).toBe(true);
	});

	it('keeps the link-by-email opt-in when a save omits the field', async () => {
		await saveOidcConfig({ ...base, linkByVerifiedEmail: true });
		expect((await getOidcPublicConfig()).linkByVerifiedEmail).toBe(true);

		// A body built without the field (an older client, a script) must not
		// reset it: the update schema leaves it undefined, not false.
		const update = oidcPolicyUpdateSchema.parse(base);
		expect(update.linkByVerifiedEmail).toBeUndefined();
		await saveOidcConfig(update);
		expect((await getOidcPublicConfig()).linkByVerifiedEmail).toBe(true);
	});

	it('refuses to hide the password form when the only admin has no password', async () => {
		seedUser('admin-1', 'admin', 'admin');
		seedProviderLink('admin-1');

		expect(await refusal(saveOidcConfig({ ...base, hidePasswordForm: true }))).toBe(
			'no-admin-password'
		);
		expect((await getOidcPublicConfig()).hidePasswordForm).toBe(false);
	});

	it('counts only admins: a password on a plain user is not an escape hatch', async () => {
		seedUser('admin-1', 'admin', 'admin');
		seedUser('user-1', 'someone', 'user');
		seedPassword('user-1');

		expect(await refusal(saveOidcConfig({ ...base, hidePasswordForm: true }))).toBe(
			'no-admin-password'
		);
	});

	it('hides the password form once an admin has one', async () => {
		seedUser('admin-1', 'admin', 'admin');
		seedPassword('admin-1');

		await saveOidcConfig({ ...base, hidePasswordForm: true });
		expect((await getOidcPublicConfig()).hidePasswordForm).toBe(true);
	});
});

describe('hasAdminWithLocalPassword', () => {
	it('is false while every admin signs in through a provider', async () => {
		seedUser('admin-1', 'admin', 'admin');
		seedProviderLink('admin-1');
		expect(await hasAdminWithLocalPassword()).toBe(false);
	});

	it('is true once an admin has a credential row', async () => {
		seedUser('admin-1', 'admin', 'admin');
		seedPassword('admin-1');
		expect(await hasAdminWithLocalPassword()).toBe(true);
	});
});
