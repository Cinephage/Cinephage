/**
 * OpenID Connect sign-in decision.
 *
 * Given the verified claims of a provider user, decide which local account
 * (if any) it signs in as and with which role. Pure decision logic plus
 * read-only lookups - the better-auth plugin (oidc-plugin.ts) owns sessions,
 * account creation and role changes.
 *
 * Rules:
 *   - Accounts are matched on the provider's `sub` only (account row with
 *     providerId 'oidc'). Never by email or username: anyone who can set a
 *     matching name at the provider could otherwise take the account over.
 *   - The groups claim maps to a role. No mapped role means no access, for
 *     new and existing accounts alike.
 *   - An unknown `sub` whose username already exists here gets
 *     'link-required': sign in with the password, then link from the profile.
 *   - Otherwise a new account is created only when the admin turned on
 *     "create accounts for new users".
 */

import { and, eq, or, sql } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { account, user } from '#lib/server/db/schema.js';
import { isHardReservedUsername, isValidUsernameFormat } from '#lib/auth/username-policy.js';
import { placeholderEmail } from '#lib/server/mediaServerLink/MediaServerUserImportService.js';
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

export async function findUserIdBySubject(sub: string): Promise<string | null> {
	const [row] = await db
		.select({ userId: account.userId })
		.from(account)
		.where(and(eq(account.providerId, OIDC_PROVIDER_ID), eq(account.accountId, sub)))
		.limit(1);
	return row?.userId ?? null;
}

async function isUsernameTaken(username: string): Promise<boolean> {
	const [hit] = await db
		.select({ id: user.id })
		.from(user)
		.where(eq(sql`lower(${user.username})`, username.toLowerCase()))
		.limit(1);
	return hit !== undefined;
}

async function isUsernameOrEmailTaken(username: string, email: string): Promise<boolean> {
	const [hit] = await db
		.select({ id: user.id })
		.from(user)
		.where(
			or(
				eq(sql`lower(${user.username})`, username.toLowerCase()),
				eq(sql`lower(${user.email})`, email.toLowerCase())
			)
		)
		.limit(1);
	return hit !== undefined;
}

export async function resolveOidcSignIn(
	identity: OidcIdentity,
	policy: Pick<OidcPolicy, 'newUserSignIn' | 'roleMappings'>
): Promise<OidcSignInDecision> {
	const role = resolveOidcRole(identity.groups, policy.roleMappings);
	if (!role) return { outcome: 'no-access' };

	const linkedUserId = await findUserIdBySubject(identity.sub);
	if (linkedUserId) return { outcome: 'existing', userId: linkedUserId, role };

	const username = identity.preferredUsername;
	if (username && (await isUsernameTaken(username))) {
		return { outcome: 'link-required' };
	}

	if (!policy.newUserSignIn) return { outcome: 'not-linked' };

	if (!username || !isValidUsernameFormat(username) || isHardReservedUsername(username)) {
		return { outcome: 'account-unavailable' };
	}
	// Only a verified address is trusted as the account email; anything else
	// gets a placeholder so an unverified claim can't occupy someone's address.
	const email =
		identity.email && identity.emailVerified ? identity.email : placeholderEmail(username, 'oidc');
	if (await isUsernameOrEmailTaken(username, email)) {
		return { outcome: 'account-unavailable' };
	}

	return { outcome: 'provision', username, email, role };
}

export async function findOidcSubjectForUser(userId: string): Promise<string | null> {
	const [row] = await db
		.select({ sub: account.accountId })
		.from(account)
		.where(and(eq(account.providerId, OIDC_PROVIDER_ID), eq(account.userId, userId)))
		.limit(1);
	return row?.sub ?? null;
}
