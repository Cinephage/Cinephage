/**
 * Account creation and session issuance, once.
 *
 * Both provider plugins used to spell out createUser + createAccount +
 * createSession themselves, with differences that were accidents rather than
 * decisions (banned mapping, role/avatar sync). They now call this file, so a
 * future better-auth plugin that hooks the sign-in pipeline (two-factor,
 * passkey) has one seam to reach instead of two endpoints to miss.
 */

import { and, eq } from 'drizzle-orm';
import { APIError } from 'better-auth/api';
import { setSessionCookie } from 'better-auth/cookies';
import { db } from '#lib/server/db/index.js';
import { account } from '#lib/server/db/schema.js';
import { runTrustedProvisioning, type ProvisioningSource } from '#lib/server/auth/provisioning.js';
import type { IdentityProfile, IdentityResolution } from './types.js';

/**
 * Structural view of the endpoint context both plugins receive. Kept narrow on
 * purpose: the pipeline must not grow a dependency on better-auth's internal
 * adapter type, which is not exported.
 */
export interface IdentityAuthContext {
	context: {
		internalAdapter: {
			createUser(
				data: Record<string, unknown>,
				options?: Record<string, unknown>
			): Promise<{ id: string }>;
			createAccount(data: Record<string, unknown>): Promise<unknown>;
			createSession(userId: string, dontRememberMe?: boolean): Promise<unknown>;
			findUserById(userId: string): Promise<{ id: string; role?: string | null } | null>;
		};
	};
}

function provisioningSource(providerId: string): ProvisioningSource {
	// The marker scopes the user.create hook, which forces role 'user' for every
	// media-server source. An unlisted provider is treated the same way, so a
	// new provider can never mint an admin by claiming one.
	if (providerId === 'oidc') return 'oidc';
	if (providerId === 'jellyfin') return 'jellyfin';
	if (providerId === 'emby') return 'emby';
	return 'plex';
}

/** Create the local account for a verified identity. No credential row. */
export async function createProvisionedUser(
	ctx: IdentityAuthContext,
	profile: IdentityProfile,
	resolution: Extract<IdentityResolution, { outcome: 'provision' }>
): Promise<string> {
	const userId = await runTrustedProvisioning(provisioningSource(profile.providerId), async () => {
		const created = await ctx.context.internalAdapter.createUser(
			{
				email: resolution.email,
				name: resolution.username,
				username: resolution.username,
				displayUsername: resolution.username,
				role: resolution.role,
				...(profile.avatarUrl ? { image: profile.avatarUrl } : {})
			},
			{ method: profile.providerId }
		);
		return created.id;
	});

	await linkIdentity(userId, profile.providerId, profile.subject);
	return userId;
}

/**
 * Attach a provider identity to an existing account. Idempotent: a second call
 * for the same (provider, subject) is a no-op, and a subject already owned by
 * another account is refused rather than re-pointed.
 */
export async function linkIdentity(
	userId: string,
	providerId: string,
	subject: string
): Promise<void> {
	const [existing] = await db
		.select({ userId: account.userId })
		.from(account)
		.where(and(eq(account.providerId, providerId), eq(account.accountId, subject)))
		.limit(1);

	if (existing) {
		if (existing.userId !== userId) {
			throw new APIError('CONFLICT', {
				code: 'IDENTITY_ALREADY_LINKED',
				message: 'This identity is linked to another account.'
			});
		}
		return;
	}

	const now = new Date().toISOString();
	await db.insert(account).values({
		id: crypto.randomUUID(),
		userId,
		providerId,
		accountId: subject,
		createdAt: now,
		updatedAt: now
	});
}

/** Remove a provider identity from an account. */
export async function unlinkIdentity(userId: string, providerId: string): Promise<boolean> {
	const deleted = await db
		.delete(account)
		.where(and(eq(account.userId, userId), eq(account.providerId, providerId)))
		.returning({ id: account.id });
	return deleted.length > 0;
}

/** The provider ids an account holds a row for (credential included). */
export async function listIdentityProvidersForUser(userId: string): Promise<string[]> {
	const rows = await db
		.select({ providerId: account.providerId })
		.from(account)
		.where(eq(account.userId, userId));
	return rows.map((row) => row.providerId);
}

/**
 * Issue an ordinary better-auth session. The admin plugin's
 * session.create.before hook still refuses banned accounts here.
 */
export async function issueSession(
	ctx: IdentityAuthContext,
	userId: string,
	rememberMe: boolean
): Promise<void> {
	const user = await ctx.context.internalAdapter.findUserById(userId);
	if (!user) {
		throw new APIError('FORBIDDEN', {
			code: 'IDENTITY_NOT_LINKED',
			message: 'This identity is not linked to a Cinephage account.'
		});
	}

	const dontRememberMe = !rememberMe;
	let session: unknown;
	try {
		session = await ctx.context.internalAdapter.createSession(userId, dontRememberMe);
	} catch (error) {
		if (error instanceof APIError) {
			throw new APIError('FORBIDDEN', { code: 'IDENTITY_BANNED', message: error.message });
		}
		throw error;
	}

	await setSessionCookie(
		ctx as unknown as Parameters<typeof setSessionCookie>[0],
		{ session, user } as never,
		dontRememberMe
	);
}
