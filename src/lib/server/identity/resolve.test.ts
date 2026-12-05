/**
 * The one sign-in decision, against a real database: sub-only matching, the
 * uniqueness rules, and the two policy flags that let providers differ without
 * a second copy of the function.
 */

import { afterAll, describe, expect, it, vi } from 'vitest';

vi.mock('#lib/logging/index.js', () => {
	const noop = vi.fn();
	return {
		logger: { info: noop, warn: noop, error: noop, debug: noop, fatal: noop, trace: noop },
		createChildLogger: vi.fn().mockReturnValue({
			info: noop,
			warn: noop,
			error: noop,
			debug: noop,
			fatal: noop,
			trace: noop
		}),
		createRequestLogger: vi.fn().mockReturnValue({ info: noop, warn: noop, error: noop }),
		runWithLogContext: vi.fn((_ctx: unknown, fn: () => unknown) => fn())
	};
});

const harness = await import('../../../test/auth-test-harness.js').then((m) =>
	m.createAuthTestHarness({ withHooks: false })
);
const { db } = await import('#lib/server/db/index.js');
const { user, account } = await import('#lib/server/db/schema.js');
const { resolveIdentity } = await import('./resolve.js');

afterAll(() => {
	harness.cleanup();
});

let counter = 0;
async function seedUser(input: { username: string; email?: string; role?: 'admin' | 'user' }) {
	counter += 1;
	const id = `user-${counter}`;
	const nowNow = new Date().toISOString();
	db.insert(user)
		.values({
			id,
			username: input.username,
			email: input.email ?? `${input.username}@test.local`,
			role: input.role ?? 'user',
			createdAt: nowNow,
			updatedAt: nowNow
		})
		.run();
	return id;
}

async function seedIdentity(userId: string, providerId: string, subject: string) {
	const nowNow = new Date().toISOString();
	db.insert(account)
		.values({
			id: `account-${counter}-${providerId}-${subject}`,
			userId,
			providerId,
			accountId: subject,
			createdAt: nowNow,
			updatedAt: nowNow
		})
		.run();
}

describe('resolveIdentity', () => {
	it('matches an existing account by provider subject only', async () => {
		const userId = await seedUser({ username: 'plexlinked' });
		await seedIdentity(userId, 'plex', 'plex-1');

		// A different username and email do not matter once the subject matches.
		const result = await resolveIdentity({
			providerId: 'plex',
			subject: 'plex-1',
			username: 'someone-else',
			email: 'else@test.local',
			allowNewUsers: false,
			onUsernameTaken: 'account-unavailable'
		});
		expect(result).toEqual({ outcome: 'matched', userId });
	});

	it('provisions an unknown subject when the provider allows new users', async () => {
		const result = await resolveIdentity({
			providerId: 'oidc',
			subject: 'sub-new',
			username: 'newperson',
			email: 'newperson@test.local',
			role: 'admin',
			allowNewUsers: true,
			onUsernameTaken: 'link-required'
		});
		expect(result).toEqual({
			outcome: 'provision',
			username: 'newperson',
			email: 'newperson@test.local',
			role: 'admin'
		});
	});

	it('refuses an unknown subject when new users are off', async () => {
		const result = await resolveIdentity({
			providerId: 'oidc',
			subject: 'sub-unknown',
			username: 'unknownperson',
			email: 'unknown@test.local',
			allowNewUsers: false,
			onUsernameTaken: 'link-required'
		});
		expect(result).toEqual({ outcome: 'not-linked' });
	});

	it('offers to link when the name is taken and the provider can prove it', async () => {
		await seedUser({ username: 'existinglocal' });
		const result = await resolveIdentity({
			providerId: 'oidc',
			subject: 'sub-clash',
			username: 'ExistingLocal',
			email: 'clash@test.local',
			allowNewUsers: true,
			onUsernameTaken: 'link-required'
		});
		expect(result).toEqual({ outcome: 'link-required', username: 'ExistingLocal' });
	});

	it('refuses a taken name when the provider cannot prove the account (Plex)', async () => {
		await seedUser({ username: 'existinglocal2' });
		const result = await resolveIdentity({
			providerId: 'plex',
			subject: 'plex-2',
			username: 'existinglocal2',
			email: 'clash2@test.local',
			allowNewUsers: true,
			onUsernameTaken: 'account-unavailable'
		});
		expect(result).toEqual({ outcome: 'account-unavailable', reason: 'username-taken' });
	});

	it('refuses a taken email', async () => {
		await seedUser({ username: 'emailowner', email: 'taken@test.local' });
		const result = await resolveIdentity({
			providerId: 'jellyfin',
			subject: 'jf-1',
			username: 'freshname',
			email: 'taken@test.local',
			allowNewUsers: true,
			onUsernameTaken: 'account-unavailable'
		});
		expect(result).toEqual({ outcome: 'account-unavailable', reason: 'email-taken' });
	});

	it('refuses a username that breaks the shared policy', async () => {
		const result = await resolveIdentity({
			providerId: 'plex',
			subject: 'plex-3',
			username: 'auth',
			email: 'auth@test.local',
			allowNewUsers: true,
			onUsernameTaken: 'account-unavailable'
		});
		expect(result).toEqual({ outcome: 'account-unavailable', reason: 'invalid-username' });
	});
});
