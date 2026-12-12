/**
 * Lockout arithmetic: which accounts lose every way in when a provider is
 * switched off or an identity is detached.
 */

import { afterAll, describe, expect, it, vi } from 'vitest';
import { and, eq } from 'drizzle-orm';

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
const { account, mediaBrowserServers, user, userMediaServerLinks } =
	await import('#lib/server/db/schema.js');
const { wouldLockOut, signInMethodsByAccount, adminHasBreakGlass, splitRisks } =
	await import('./guards.js');

afterAll(() => {
	harness.cleanup();
});

const now = new Date().toISOString();
const PLEX_ID = 'plex-server';
const JELLYFIN_ID = 'jellyfin-server';
const EMBY_ID = 'emby-server';

function seedServer(id: string, serverType: 'plex' | 'jellyfin' | 'emby', plexSignIn: boolean) {
	db.insert(mediaBrowserServers)
		.values({
			id,
			name: id,
			serverType,
			host: 'http://127.0.0.1:1234',
			apiKey: 'test-key',
			enabled: true,
			plexSignIn
		})
		.run();
}

function seedUser(id: string, username: string, role: 'admin' | 'user') {
	db.insert(user)
		.values({
			id,
			username,
			email: `${id}@test.local`,
			role,
			createdAt: now,
			updatedAt: now
		})
		.run();
}

function seedAccount(userId: string, providerId: string, subject: string, password?: string) {
	db.insert(account)
		.values({
			id: `acc-${userId}-${providerId}-${subject}`,
			userId,
			providerId,
			accountId: subject,
			password: password ?? null,
			createdAt: now,
			updatedAt: now
		})
		.run();
}

function seedLink(userId: string, serverId: string, serverUserId: string) {
	db.insert(userMediaServerLinks)
		.values({ userId, serverId, serverUserId, serverUsername: serverUserId })
		.run();
}

seedServer(PLEX_ID, 'plex', true);
seedServer(JELLYFIN_ID, 'jellyfin', false);
seedServer(EMBY_ID, 'emby', false);

// Password admin: the break-glass account.
seedUser('u-root', 'root', 'admin');
seedAccount('u-root', 'credential', 'u-root', 'hashed');

// Plex-only viewer: no credential row, one link on a sign-in Plex server.
seedUser('u-plex', 'plexonly', 'user');
seedLink('u-plex', PLEX_ID, 'plex-user-1');

// Jellyfin-only viewer.
seedUser('u-jf', 'jfonly', 'user');
seedLink('u-jf', JELLYFIN_ID, 'jf-user-1');

// Emby-only viewer (no Quick Connect, so sign-in is password-based)
seedUser('u-emby', 'embyonly', 'user');
seedLink('u-emby', EMBY_ID, 'emby-user-1');

// SSO-only admin: no credential row, an OIDC identity.
seedUser('u-sso', 'ssoroot', 'admin');
seedAccount('u-sso', 'oidc', 'sub-root');

// Mixed account: password + a Plex link.
seedUser('u-mixed', 'mixed', 'user');
seedAccount('u-mixed', 'credential', 'u-mixed', 'hashed');
seedLink('u-mixed', PLEX_ID, 'plex-user-2');

describe('wouldLockOut', () => {
	it('lists the Plex-only account when Plex sign-in is switched off', async () => {
		const risks = await wouldLockOut({ kind: 'disable-provider', provider: 'plex' });
		expect(risks.map((risk) => risk.username)).toEqual(['plexonly']);
		expect(splitRisks(risks).admins).toHaveLength(0);
	});

	it('lists the SSO-only admin when SSO is switched off', async () => {
		const risks = await wouldLockOut({ kind: 'disable-provider', provider: 'oidc' });
		expect(risks.map((risk) => risk.username)).toEqual(['ssoroot']);
		expect(splitRisks(risks).admins).toHaveLength(1);
	});

	it('leaves accounts with another method alone', async () => {
		const risks = await wouldLockOut({
			kind: 'unlink',
			userId: 'u-mixed',
			providerId: 'plex',
			serverId: PLEX_ID
		});
		expect(risks).toHaveLength(0);
	});

	it('flags an account whose only link is being removed', async () => {
		const risks = await wouldLockOut({
			kind: 'unlink',
			userId: 'u-jf',
			providerId: 'jellyfin',
			serverId: JELLYFIN_ID
		});
		expect(risks.map((risk) => risk.userId)).toEqual(['u-jf']);
	});

	it('flags an Emby-only account whose only link is being removed', async () => {
		const risks = await wouldLockOut({
			kind: 'unlink',
			userId: 'u-emby',
			providerId: 'emby',
			serverId: EMBY_ID
		});
		expect(risks.map((risk) => risk.userId)).toEqual(['u-emby']);
	});

	it('scopes a server switch to that server', async () => {
		// A second Plex server that still offers sign-in keeps u-plex alive.
		seedServer('plex-server-2', 'plex', true);
		seedLink('u-plex', 'plex-server-2', 'plex-user-1');

		const risks = await wouldLockOut({
			kind: 'disable-provider',
			provider: 'plex',
			serverId: PLEX_ID
		});
		expect(risks.map((risk) => risk.username)).not.toContain('plexonly');
	});
});

describe('signInMethodsByAccount', () => {
	it('reports every way in, from account rows and links', async () => {
		const methods = await signInMethodsByAccount();
		expect(methods.get('u-root')).toEqual(['password']);
		expect(methods.get('u-plex')?.sort()).toEqual(['plex']);
		expect(methods.get('u-mixed')?.sort()).toEqual(['password', 'plex']);
		expect(methods.get('u-sso')).toEqual(['oidc']);
	});
});

describe('adminHasBreakGlass', () => {
	it('is true while a password admin exists and false once one does not', async () => {
		expect(await adminHasBreakGlass()).toBe(true);

		// Drop the only local password: the break-glass form is the last way in,
		// and it no longer works.
		db.update(account)
			.set({ password: null })
			.where(and(eq(account.userId, 'u-root'), eq(account.providerId, 'credential')))
			.run();
		expect(await adminHasBreakGlass()).toBe(false);

		// Restore the seeded state for the rest of the file.
		db.update(account)
			.set({ password: 'hashed' })
			.where(and(eq(account.userId, 'u-root'), eq(account.providerId, 'credential')))
			.run();
		expect(await adminHasBreakGlass()).toBe(true);
	});
});
