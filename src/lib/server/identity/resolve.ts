/**
 * The one sign-in decision.
 *
 * Given a verified provider identity, decide which local account it signs in as.
 * Provider-specific policy arrives as two flags, never as a second copy of this
 * function:
 *
 *   - allowNewUsers: may an unknown subject get an account at all
 *   - onUsernameTaken: is a name clash an offer to link ('link-required') or a
 *     refusal ('account-unavailable'). OIDC offers to link because the person
 *     can prove the local account with a password; Plex has no such proof.
 *
 * Everything else is identical for every provider, which is the point: the
 * username/email uniqueness rules, the ordering, and the `sub`-only match exist
 * once.
 */

import { and, eq, sql } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { account, user } from '#lib/server/db/schema.js';
import { isHardReservedUsername, isValidUsernameFormat } from '#lib/auth/username-policy.js';
import type { IdentityResolution, IdentityRole } from './types.js';

export interface IdentityResolutionInput {
	providerId: string;
	subject: string;
	username: string;
	email: string;
	role?: IdentityRole;
	allowNewUsers: boolean;
	onUsernameTaken: 'link-required' | 'account-unavailable';
}

/** The local account already linked to this provider subject, if any. */
export async function findUserIdByIdentity(
	providerId: string,
	subject: string
): Promise<string | null> {
	const [row] = await db
		.select({ userId: account.userId })
		.from(account)
		.where(and(eq(account.providerId, providerId), eq(account.accountId, subject)))
		.limit(1);
	return row?.userId ?? null;
}

/** The provider subject linked to a local account, if any. */
export async function findIdentityForUser(
	providerId: string,
	userId: string
): Promise<string | null> {
	const [row] = await db
		.select({ subject: account.accountId })
		.from(account)
		.where(and(eq(account.providerId, providerId), eq(account.userId, userId)))
		.limit(1);
	return row?.subject ?? null;
}

/**
 * The local account with this email, compared case-insensitively. Only for a
 * provider that opted in to linking by a verified address (see oidcSignIn.ts):
 * the default match is by subject alone.
 */
export async function findUserIdByEmail(email: string): Promise<string | null> {
	const [hit] = await db
		.select({ id: user.id })
		.from(user)
		.where(eq(sql`lower(${user.email})`, email.toLowerCase()))
		.limit(1);
	return hit?.id ?? null;
}

async function isUsernameTaken(username: string): Promise<boolean> {
	const [hit] = await db
		.select({ id: user.id })
		.from(user)
		.where(eq(sql`lower(${user.username})`, username.toLowerCase()))
		.limit(1);
	return hit !== undefined;
}

async function isEmailTaken(email: string): Promise<boolean> {
	const [hit] = await db
		.select({ id: user.id })
		.from(user)
		.where(eq(sql`lower(${user.email})`, email.toLowerCase()))
		.limit(1);
	return hit !== undefined;
}

export async function resolveIdentity(input: IdentityResolutionInput): Promise<IdentityResolution> {
	const linked = await findUserIdByIdentity(input.providerId, input.subject);
	if (linked) return { outcome: 'matched', userId: linked };

	if (await isUsernameTaken(input.username)) {
		return input.onUsernameTaken === 'link-required'
			? { outcome: 'link-required', username: input.username }
			: { outcome: 'account-unavailable', reason: 'username-taken' };
	}

	if (!input.allowNewUsers) return { outcome: 'not-linked' };

	if (!isValidUsernameFormat(input.username) || isHardReservedUsername(input.username)) {
		return { outcome: 'account-unavailable', reason: 'invalid-username' };
	}

	if (await isEmailTaken(input.email)) {
		return { outcome: 'account-unavailable', reason: 'email-taken' };
	}

	return {
		outcome: 'provision',
		username: input.username,
		email: input.email,
		role: input.role ?? 'user'
	};
}
