/**
 * "Never remove somebody's last way in", as one calculation.
 *
 * The rule used to be attached to individual fields: one guard in the OIDC
 * settings save, one in the self-service unlink, and none at all on the Plex
 * sign-in toggle or on disabling SSO. It is now computed from the transition:
 * take the account's current sign-in methods, apply what the write would
 * remove, and report every account left with none.
 *
 * Two rules live here because they answer different questions:
 *   - wouldLockOut(change): who would lose every method (provider switches,
 *     unlink). Refuse when an administrator is in the list.
 *   - adminHasBreakGlass(): does any admin still hold a local password, so the
 *     /login?local=1 form works during a provider outage.
 */

import { eq } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { account, mediaBrowserServers, user, userMediaServerLinks } from '#lib/server/db/schema.js';
import { hasAdminWithLocalPassword } from '#lib/server/auth/local-login.js';

export type SignInMethod = 'password' | 'oidc' | 'plex' | 'jellyfin' | 'emby';

export interface LockoutRisk {
	userId: string;
	username: string;
	role: string;
	/** What the account would still have after the change. */
	remaining: SignInMethod[];
}

export type LockoutChange =
	/** The provider stops being offered at all. `serverId` scopes a Plex server. */
	| { kind: 'disable-provider'; provider: 'oidc' | 'plex'; serverId?: string }
	/** One identity is detached from one account. */
	| { kind: 'unlink'; userId: string; providerId: string; serverId?: string };

export class LockoutError extends Error {
	constructor(readonly risks: LockoutRisk[]) {
		super('This change would leave an administrator with no way to sign in.');
		this.name = 'LockoutError';
	}
}

interface AccountSignIn {
	userId: string;
	username: string;
	role: string;
	/** Methods implied by an account row (a real identity anywhere). */
	fromAccount: Set<SignInMethod>;
	/** Media-server links, which also make that provider usable. */
	links: Array<{ serverId: string; serverType: string; plexSignIn: boolean }>;
}

function methodsOf(entry: AccountSignIn, change?: LockoutChange): Set<SignInMethod> {
	// A link only counts while its own server still offers sign-in.
	const keptLinks = entry.links.filter(
		(link) =>
			!(
				change?.kind === 'unlink' &&
				change.serverId !== undefined &&
				link.serverId === change.serverId
			)
	);
	const methods = new Set<SignInMethod>(entry.fromAccount);
	for (const link of keptLinks) {
		if (link.serverType === 'jellyfin') methods.add('jellyfin');
		if (link.serverType === 'emby') methods.add('emby');
		if (link.serverType === 'plex' && link.plexSignIn) methods.add('plex');
	}

	if (!change) return methods;

	if (change.kind === 'disable-provider') {
		if (change.provider === 'oidc') {
			methods.delete('oidc');
		}

		if (change.provider === 'plex') {
			methods.delete('plex');
			// Turning Plex off entirely leaves nobody a Plex way in. Turning off
			// one server leaves every other sign-in server working, and a stored
			// identity row outlives any single server (access is re-checked).
			if (change.serverId === undefined) return methods;
			if (entry.fromAccount.has('plex')) {
				methods.add('plex');
				return methods;
			}
			for (const link of keptLinks) {
				if (link.serverType === 'plex' && link.plexSignIn && link.serverId !== change.serverId) {
					methods.add('plex');
				}
			}
		}
	}

	return methods;
}

async function loadSignInState(): Promise<AccountSignIn[]> {
	const users = await db
		.select({ id: user.id, username: user.username, role: user.role })
		.from(user);
	const accounts = await db
		.select({
			userId: account.userId,
			providerId: account.providerId,
			password: account.password
		})
		.from(account);
	const links = await db
		.select({
			userId: userMediaServerLinks.userId,
			serverId: userMediaServerLinks.serverId,
			serverType: mediaBrowserServers.serverType,
			plexSignIn: mediaBrowserServers.plexSignIn,
			enabled: mediaBrowserServers.enabled
		})
		.from(userMediaServerLinks)
		.innerJoin(mediaBrowserServers, eq(userMediaServerLinks.serverId, mediaBrowserServers.id));

	const byUser = new Map<string, AccountSignIn>();
	for (const row of users) {
		byUser.set(row.id, {
			userId: row.id,
			username: row.username ?? row.id,
			role: row.role,
			fromAccount: new Set(),
			links: []
		});
	}

	for (const row of accounts) {
		const entry = byUser.get(row.userId);
		if (!entry) continue;
		if (row.providerId === 'credential') {
			if (row.password) entry.fromAccount.add('password');
			continue;
		}
		if (
			row.providerId === 'oidc' ||
			row.providerId === 'plex' ||
			row.providerId === 'jellyfin' ||
			row.providerId === 'emby'
		) {
			entry.fromAccount.add(row.providerId);
		}
	}

	for (const row of links) {
		const entry = byUser.get(row.userId);
		if (!entry || row.enabled === false) continue;
		entry.links.push({
			serverId: row.serverId,
			serverType: row.serverType,
			plexSignIn: row.plexSignIn === true
		});
	}

	return [...byUser.values()];
}

/** Accounts that the change would leave with no sign-in method at all. */
export async function wouldLockOut(change: LockoutChange): Promise<LockoutRisk[]> {
	const state = await loadSignInState();
	const risks: LockoutRisk[] = [];

	for (const entry of state) {
		if (change.kind === 'unlink' && entry.userId !== change.userId) continue;
		const remaining = methodsOf(entry, change);
		if (remaining.size === 0) {
			risks.push({
				userId: entry.userId,
				username: entry.username,
				role: entry.role,
				remaining: []
			});
		}
	}

	return risks;
}

/** Every account's current methods - the read side of the same calculation. */
export async function signInMethodsByAccount(): Promise<Map<string, SignInMethod[]>> {
	const state = await loadSignInState();
	return new Map(state.map((entry) => [entry.userId, [...methodsOf(entry)]]));
}

export function splitRisks(risks: LockoutRisk[]): { admins: LockoutRisk[]; users: LockoutRisk[] } {
	return {
		admins: risks.filter((risk) => risk.role === 'admin'),
		users: risks.filter((risk) => risk.role !== 'admin')
	};
}

/**
 * Does any administrator still hold a local password, so the password form at
 * /login?local=1 works while the identity provider is down?
 */
export async function adminHasBreakGlass(): Promise<boolean> {
	return hasAdminWithLocalPassword();
}
