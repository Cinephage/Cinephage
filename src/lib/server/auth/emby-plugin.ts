/**
 * "Sign in with Emby" as a better-auth plugin, over username/password.
 *
 *   POST {AUTH_BASE_PATH}/emby/sign-in { username, password, rememberMe? }
 *        -> { status: 'signed-in' }
 *
 * Emby has no Quick Connect equivalent (that device-code flow is
 * Jellyfin-only), so this verifies the credentials directly against the
 * server through /Users/AuthenticateByName and discards the password
 * immediately once the identity is read - same no-stored-credentials policy
 * as Jellyfin/Plex.
 */

import { z } from 'zod';
import type { BetterAuthPlugin } from 'better-auth';
import { APIError, createAuthEndpoint } from 'better-auth/api';
import { createChildLogger } from '#lib/logging/index.js';
import {
	authenticateJellyfinUser,
	embySubject,
	JellyfinUnavailableError
} from '#lib/server/identity/providers/jellyfin.js';
import { resolveIdentity } from '#lib/server/identity/resolve.js';
import { placeholderEmail } from '#lib/server/identity/placeholder-email.js';
import {
	createProvisionedUser,
	issueSession,
	linkIdentity
} from '#lib/server/identity/provision.js';
import { IDENTITY_ERROR_CODES } from '#lib/server/identity/types.js';
import { mediaServerLinkService } from '#lib/server/mediaServerLink/MediaServerLinkService.js';
import { getMediaBrowserManager } from '#lib/server/notifications/mediabrowser/MediaBrowserManager.js';
import { isSetupComplete } from './setup.js';

const logger = createChildLogger({ module: 'EmbySignIn', logDomain: 'auth' });

/**
 * The server a password sign-in runs against: the first enabled Emby
 * server. Same one-button-per-provider reasoning as jellyfin-plugin.ts.
 */
async function identityServer() {
	const manager = getMediaBrowserManager();
	const server = (await manager.getServers()).find(
		(candidate) => candidate.enabled && candidate.serverType === 'emby' && candidate.embySignIn
	);
	return server ? manager.getServerRecord(server.id) : null;
}

function refuse(status: 'FORBIDDEN' | 'CONFLICT' | 'BAD_GATEWAY', code: string, message: string) {
	return new APIError(status, { code, message });
}

export const embyAuth = () =>
	({
		id: 'emby-auth',
		endpoints: {
			embySignIn: createAuthEndpoint(
				'/emby/sign-in',
				{
					method: 'POST',
					body: z.object({
						username: z.string().min(1).max(128),
						password: z.string().min(1).max(256),
						rememberMe: z.boolean().optional()
					})
				},
				async (ctx) => {
					if (!(await isSetupComplete())) {
						throw refuse(
							'FORBIDDEN',
							IDENTITY_ERROR_CODES.unavailable,
							'Emby sign-in is not available.'
						);
					}

					const server = await identityServer();
					if (!server) {
						throw refuse(
							'FORBIDDEN',
							IDENTITY_ERROR_CODES.unavailable,
							'No Emby server is configured for sign-in.'
						);
					}

					let identity;
					try {
						identity = await authenticateJellyfinUser(server, ctx.body.username, ctx.body.password);
					} catch (error) {
						logger.warn({ err: error }, '[EmbySignIn] authenticate failed');
						throw refuse(
							'BAD_GATEWAY',
							IDENTITY_ERROR_CODES.upstream,
							error instanceof JellyfinUnavailableError
								? error.message
								: 'Could not reach the Emby server.'
						);
					}

					if (!identity) {
						throw refuse(
							'FORBIDDEN',
							IDENTITY_ERROR_CODES.noAccess,
							'Incorrect Emby username or password.'
						);
					}

					const subject = embySubject(server.id, identity.userId);

					// Accounts linked before this provider could sign in have a link
					// row but no identity row: adopt them here, once.
					let userId: string | null = null;
					const linked = await mediaServerLinkService.findUsersLinkedToServerAccount(
						[server.id],
						identity.userId
					);
					if (linked.length === 1) {
						userId = linked[0]!;
						await linkIdentity(userId, 'emby', subject);
					} else if (linked.length > 1) {
						throw refuse(
							'CONFLICT',
							IDENTITY_ERROR_CODES.ambiguous,
							'This Emby account is linked to more than one Cinephage account.'
						);
					} else {
						const resolution = await resolveIdentity({
							providerId: 'emby',
							subject,
							username: identity.name,
							email: placeholderEmail(identity.name, server.id),
							allowNewUsers: false,
							onUsernameTaken: 'account-unavailable'
						});

						switch (resolution.outcome) {
							case 'matched':
								userId = resolution.userId;
								break;
							case 'provision':
								// Not reachable while allowNewUsers is false; kept so the
								// policy can be turned on without a second code path.
								userId = await createProvisionedUser(
									ctx,
									{
										providerId: 'emby',
										subject,
										username: resolution.username,
										email: resolution.email
									},
									{ ...resolution, role: 'user' }
								);
								break;
							case 'not-linked':
								throw refuse(
									'FORBIDDEN',
									IDENTITY_ERROR_CODES.notLinked,
									'This Emby account is not linked to a Cinephage account.'
								);
							case 'link-required':
							case 'account-unavailable':
								throw refuse(
									'CONFLICT',
									IDENTITY_ERROR_CODES.accountUnavailable,
									'An account could not be matched to this Emby user.'
								);
						}
					}

					// Attribution (avatars, the users list) is separate from identity.
					await mediaServerLinkService.linkValidatedServerUser(
						userId,
						server.id,
						identity.userId,
						identity.name
					);

					await issueSession(ctx, userId, ctx.body.rememberMe === true);
					logger.info({ userId, serverId: server.id }, '[EmbySignIn] Signed in');
					return ctx.json({ status: 'signed-in' });
				}
			)
		},
		rateLimit: [
			// Real password attempts, unlike Jellyfin's Quick Connect approval
			// poll - rate-limited like a login form, not a status check.
			{ pathMatcher: (path: string) => path === '/emby/sign-in', window: 900, max: 10 }
		]
	}) satisfies BetterAuthPlugin;
