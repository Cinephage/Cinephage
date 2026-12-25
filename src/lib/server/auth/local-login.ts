/**
 * Local (username + password) login availability.
 *
 * An account has local login exactly when it has a credential account row
 * with a password. Plex-only accounts (imported from, or provisioned by, a
 * Plex server with "Sign in with Plex" on) are created without one, so the
 * password sign-in route rejects them as invalid credentials. An admin
 * password reset (admin/set-user-password) creates the row, which is the
 * deliberate way to turn local login on for such an account.
 */

import { and, eq, isNotNull } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { account, user } from '#lib/server/db/schema.js';

export async function hasLocalPassword(userId: string): Promise<boolean> {
	const [row] = await db
		.select({ id: account.id })
		.from(account)
		.where(
			and(
				eq(account.userId, userId),
				eq(account.providerId, 'credential'),
				isNotNull(account.password)
			)
		)
		.limit(1);
	return row !== undefined;
}

/**
 * Whether any admin can still sign in without an external provider. This is the
 * escape hatch every "hide the local form" decision has to leave open: an
 * account with no credential row cannot use the break-glass password form at
 * /login?local=1, so if the provider is unreachable nobody gets in.
 */
export async function hasAdminWithLocalPassword(): Promise<boolean> {
	const [row] = await db
		.select({ id: account.id })
		.from(account)
		.innerJoin(user, eq(user.id, account.userId))
		.where(
			and(eq(user.role, 'admin'), eq(account.providerId, 'credential'), isNotNull(account.password))
		)
		.limit(1);
	return row !== undefined;
}
