/**
 * OpenID Connect sign-in decision.
 *
 * Given the verified claims of a provider user, decide which local account it
 * signs in as and with which role. The account-resolution rules live in
 * identity/resolve.ts; this file supplies what is OIDC-specific: claims
 * normalisation, the group-to-role mapping, and the fact that a name clash is
 * an offer to link (the person can prove the local account with its password).
 *
 * Rules that must not drift:
 *   - Accounts are matched on the provider's `sub` (account row with
 *     providerId 'oidc'). Never by username. By email only when the admin
 *     turned on linkByVerifiedEmail, and then only for an address the
 *     provider marks verified, that is not a placeholder, on an account with
 *     no other SSO identity.
 *   - No mapped role means no access, for new and existing accounts alike.
 *   - An unverified `email` claim gets a placeholder, never the address.
 */

import { isHardReservedUsername, isValidUsernameFormat } from '#lib/auth/username-policy.js';
import { isPlaceholderEmail, placeholderEmail } from '#lib/server/identity/placeholder-email.js';
import {
	findIdentityForUser,
	findUserIdByEmail,
	findUserIdByIdentity,
	resolveIdentity
} from '#lib/server/identity/resolve.js';
import type { OidcPolicy, OidcRoleMapping } from './oidc-config.js';

export const OIDC_PROVIDER_ID = 'oidc';

export type OidcRole = 'admin' | 'user';

export interface OidcIdentity {
	sub: string;
	preferredUsername: string | null;
	email: string | null;
	emailVerified: boolean;
	picture: string | null;
	groups: string[];
}

export type OidcSignInDecision =
	| { outcome: 'existing'; userId: string; role: OidcRole }
	/** Unknown `sub` whose verified email matches an account: link it, then sign in. */
	| { outcome: 'link-by-email'; userId: string; role: OidcRole }
	| { outcome: 'provision'; username: string; email: string; role: OidcRole }
	/** Not in any group that maps to a role. */
	| { outcome: 'no-access' }
	/** Unknown `sub`, and new-user sign-in is off. */
	| { outcome: 'not-linked' }
	/** Unknown `sub`, but its username belongs to an existing local account. */
	| { outcome: 'link-required' }
	/** Would provision, but the username or email can't become an account. */
	| { outcome: 'account-unavailable' };

function readString(value: unknown): string | null {
	return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

/** Group names from a claim that may be an array, a single string, or absent. */
function readGroups(value: unknown): string[] {
	if (Array.isArray(value)) {
		return value.filter((entry): entry is string => typeof entry === 'string');
	}
	if (typeof value === 'string' && value !== '') return [value];
	return [];
}

/** Only absolute http(s) URLs are usable as an avatar `src`. */
function readPictureUrl(value: unknown): string | null {
	const raw = readString(value);
	if (!raw) return null;
	try {
		const url = new URL(raw);
		return url.protocol === 'https:' || url.protocol === 'http:' ? url.toString() : null;
	} catch {
		return null;
	}
}

/** Normalize verified ID-token/userinfo claims. Returns null without a `sub`. */
export function readOidcIdentity(
	claims: Record<string, unknown>,
	groupsClaim: string
): OidcIdentity | null {
	const sub = readString(claims.sub);
	if (!sub) return null;
	return {
		sub,
		preferredUsername: readString(claims.preferred_username),
		email: readString(claims.email),
		emailVerified: claims.email_verified === true,
		picture: readPictureUrl(claims.picture),
		groups: readGroups(claims[groupsClaim])
	};
}

/**
 * Role for a set of groups: admin beats user. With no `user` rows, everyone
 * is allowed as a user; with any `user` row, membership is required.
 */
export function resolveOidcRole(groups: string[], mappings: OidcRoleMapping[]): OidcRole | null {
	const memberOf = new Set(groups);
	if (mappings.some((row) => row.role === 'admin' && memberOf.has(row.group))) return 'admin';
	const userRows = mappings.filter((row) => row.role === 'user');
	if (userRows.length === 0) return 'user';
	return userRows.some((row) => memberOf.has(row.group)) ? 'user' : null;
}

/**
 * Role to store when syncing an existing account at sign-in, or null to leave
 * it as is. While no group maps to admin, the mappings cannot express admin at
 * all (everyone resolves to user), so they never demote an admin: otherwise
 * the first SSO sign-in of a linked admin would silently take the role away.
 */
export function syncedOidcRole(
	current: string | undefined,
	mapped: OidcRole,
	mappings: OidcRoleMapping[]
): OidcRole | null {
	if (current === mapped) return null;
	if (current === 'admin' && !mappings.some((row) => row.role === 'admin')) return null;
	return mapped;
}

export async function findUserIdBySubject(sub: string): Promise<string | null> {
	return findUserIdByIdentity(OIDC_PROVIDER_ID, sub);
}

export async function findOidcSubjectForUser(userId: string): Promise<string | null> {
	return findIdentityForUser(OIDC_PROVIDER_ID, userId);
}

/**
 * The account an unknown `sub` may adopt by its verified email, or null.
 * Refuses unverified and placeholder addresses (a provider could otherwise
 * claim `bob@plex.users.local`), a `sub` that is already linked (the normal
 * path signs it in), and an account that already has a different SSO
 * identity.
 */
export async function findUserIdByVerifiedEmail(identity: OidcIdentity): Promise<string | null> {
	if (!identity.email || !identity.emailVerified || isPlaceholderEmail(identity.email)) {
		return null;
	}
	if (await findUserIdByIdentity(OIDC_PROVIDER_ID, identity.sub)) return null;
	const userId = await findUserIdByEmail(identity.email);
	if (!userId) return null;
	if (await findIdentityForUser(OIDC_PROVIDER_ID, userId)) return null;
	return userId;
}

export async function resolveOidcSignIn(
	identity: OidcIdentity,
	policy: Pick<OidcPolicy, 'newUserSignIn' | 'roleMappings'> & {
		linkByVerifiedEmail?: boolean;
	}
): Promise<OidcSignInDecision> {
	const role = resolveOidcRole(identity.groups, policy.roleMappings);
	if (!role) return { outcome: 'no-access' };

	if (policy.linkByVerifiedEmail) {
		const userId = await findUserIdByVerifiedEmail(identity);
		if (userId) return { outcome: 'link-by-email', userId, role };
	}

	const username = identity.preferredUsername;
	if (!username) {
		// No name to key an account on: only an identity that already exists
		// (matched by sub) can sign in.
		const linked = await findUserIdByIdentity(OIDC_PROVIDER_ID, identity.sub);
		return linked
			? { outcome: 'existing', userId: linked, role }
			: { outcome: 'account-unavailable' };
	}

	if (!isValidUsernameFormat(username) || isHardReservedUsername(username)) {
		const linked = await findUserIdByIdentity(OIDC_PROVIDER_ID, identity.sub);
		// An existing identity still signs in even if the provider's current
		// display name no longer satisfies the local policy.
		return linked
			? { outcome: 'existing', userId: linked, role }
			: { outcome: 'account-unavailable' };
	}

	// Only a verified address is trusted as the account email.
	const email =
		identity.email && identity.emailVerified ? identity.email : placeholderEmail(username, 'oidc');

	const resolution = await resolveIdentity({
		providerId: OIDC_PROVIDER_ID,
		subject: identity.sub,
		username,
		email,
		role,
		allowNewUsers: policy.newUserSignIn,
		onUsernameTaken: 'link-required'
	});

	switch (resolution.outcome) {
		case 'matched':
			return { outcome: 'existing', userId: resolution.userId, role };
		case 'provision':
			return {
				outcome: 'provision',
				username: resolution.username,
				email: resolution.email,
				role
			};
		case 'link-required':
			return { outcome: 'link-required' };
		case 'not-linked':
			return { outcome: 'not-linked' };
		case 'account-unavailable':
			return { outcome: 'account-unavailable' };
	}
}
