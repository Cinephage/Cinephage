/**
 * "Sign in with Jellyfin" as a better-auth plugin, over Quick Connect.
 *
 *   POST {AUTH_BASE_PATH}/jellyfin/quick-connect  -> { handle, code, serverName, serverHost, expiresAt }
 *   POST {AUTH_BASE_PATH}/jellyfin/sign-in        { handle, rememberMe? }
 *        -> { status: 'pending' } | { status: 'expired' } | { status: 'signed-in' }
 *
 * The browser shows the code, the user approves it in Jellyfin's own UI, and
 * this endpoint polls the server until it answers with an identity. The access
 * token behind that answer is never stored: the identity is read, the local
 * account resolved through identity/resolve.ts, and an ordinary better-auth
 * session issued, so bans and session revocation behave as everywhere else.
 *
 * Quick Connect is a device-code flow, so this is also the shape a future
 * provider (Emby, a TV app) reuses rather than a second popup implementation.
 */

import { z } from 'zod';
import type { BetterAuthPlugin } from 'better-auth';
import { APIError, createAuthEndpoint } from 'better-auth/api';
import { createChildLogger } from '#lib/logging/index.js';
import {
	isQuickConnectEnabled,
	jellyfinSubject,
	pollQuickConnect,
	startQuickConnect,
	QUICK_CONNECT_TTL_MS,
	type JellyfinIdentity
} from '#lib/server/identity/providers/jellyfin.js';
import { pendingChallenges, PendingCapacityError } from '#lib/server/identity/pending.js';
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

const logger = createChildLogger({ module: 'JellyfinSignIn', logDomain: 'auth' });

/**
 * The server a Quick Connect sign-in runs against: the first enabled Jellyfin
 * server. The login page offers one button per provider, not per server; with
 * several servers the first is the identity authority and the others are
 * attribution.
 */
async function identityServer() {
	const manager = getMediaBrowserManager();
	const server = (await manager.getServers()).find(
		(candidate) =>
			candidate.enabled && candidate.serverType === 'jellyfin' && candidate.jellyfinSignIn
	);
	return server ? manager.getServerRecord(server.id) : null;
}

function refuse(
	status: 'FORBIDDEN' | 'CONFLICT' | 'BAD_GATEWAY' | 'TOO_MANY_REQUESTS',
	code: string,
	message: string
) {
	return new APIError(status, { code, message });
}

export const jellyfinAuth = () =>
	({
		id: 'jellyfin-auth',
		endpoints: {
			jellyfinQuickConnect: createAuthEndpoint(
				'/jellyfin/quick-connect',
				{ method: 'POST' },
				async (ctx) => {
					if (!(await isSetupComplete())) {
						throw refuse(
							'FORBIDDEN',
							IDENTITY_ERROR_CODES.unavailable,
							'Jellyfin sign-in is not available.'
						);
					}

					const server = await identityServer();
					if (!server) {
						throw refuse(
							'FORBIDDEN',
							IDENTITY_ERROR_CODES.unavailable,
							'No Jellyfin server is configured for sign-in.'
						);
					}

					if (!(await isQuickConnectEnabled(server))) {
						throw refuse(
							'FORBIDDEN',
							IDENTITY_ERROR_CODES.unavailable,
							'Quick Connect is disabled on the Jellyfin server.'
						);
					}

					try {
						const { code, secret } = await startQuickConnect(server);
						const { handle, expiresAt } = pendingChallenges.register<JellyfinIdentity>({
							provider: 'jellyfin',
							owner: { kind: 'sign-in' },
							ttlMs: QUICK_CONNECT_TTL_MS,
							poll: () => pollQuickConnect(server, secret)
						});
						return ctx.json({
							handle,
							code,
							serverName: server.name,
							serverHost: server.host,
							expiresAt
						});
					} catch (error) {
						if (error instanceof PendingCapacityError) {
							throw refuse(
								'TOO_MANY_REQUESTS',
								IDENTITY_ERROR_CODES.rateLimited,
								'Too many sign-in attempts in flight. Try again shortly.'
							);
						}
						logger.warn({ err: error }, '[JellyfinSignIn] Quick Connect start failed');
						throw refuse(
							'BAD_GATEWAY',
							IDENTITY_ERROR_CODES.upstream,
							'Could not reach the Jellyfin server.'
						);
					}
				}
			),

			jellyfinSignIn: createAuthEndpoint(
				'/jellyfin/sign-in',
				{
					method: 'POST',
					body: z.object({
						handle: z.string().min(1).max(128),
						rememberMe: z.boolean().optional()
					})
				},
				async (ctx) => {
					let poll;
					try {
						poll = await pendingChallenges.poll<JellyfinIdentity>(ctx.body.handle, {
							kind: 'sign-in'
						});
					} catch (error) {
						logger.warn({ err: error }, '[JellyfinSignIn] Quick Connect poll failed');
						throw refuse(
							'BAD_GATEWAY',
							IDENTITY_ERROR_CODES.upstream,
							'Could not reach the Jellyfin server.'
						);
					}

					if (poll.status !== 'ready') {
						return ctx.json({ status: poll.status });
					}

					const identity = poll.value;
					const subject = jellyfinSubject(identity.serverId, identity.serverUserId);

					// Accounts linked before this provider could sign in have a link
					// row but no identity row: adopt them here, once.
					let userId: string | null = null;
					const linked = await mediaServerLinkService.findUsersLinkedToServerAccount(
						[identity.serverId],
						identity.serverUserId
					);
					if (linked.length === 1) {
						userId = linked[0]!;
						await linkIdentity(userId, 'jellyfin', subject);
					} else if (linked.length > 1) {
						throw refuse(
							'CONFLICT',
							IDENTITY_ERROR_CODES.ambiguous,
							'This Jellyfin account is linked to more than one Cinephage account.'
						);
					} else {
						const resolution = await resolveIdentity({
							providerId: 'jellyfin',
							subject,
							username: identity.username,
							email: placeholderEmail(identity.username, identity.serverId),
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
										providerId: 'jellyfin',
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
									'This Jellyfin account is not linked to a Cinephage account.'
								);
							case 'link-required':
							case 'account-unavailable':
								throw refuse(
									'CONFLICT',
									IDENTITY_ERROR_CODES.accountUnavailable,
									'An account could not be matched to this Jellyfin user.'
								);
						}
					}

					// Attribution (avatars, the users list) is separate from identity.
					await mediaServerLinkService.linkValidatedServerUser(
						userId,
						identity.serverId,
						identity.serverUserId,
						identity.username
					);

					await issueSession(ctx, userId, ctx.body.rememberMe === true);
					logger.info({ userId, serverId: identity.serverId }, '[JellyfinSignIn] Signed in');
					return ctx.json({ status: 'signed-in' });
				}
			)
		},
		rateLimit: [
			{ pathMatcher: (path: string) => path === '/jellyfin/quick-connect', window: 900, max: 15 },
			{ pathMatcher: (path: string) => path === '/jellyfin/sign-in', window: 600, max: 600 }
		]
	}) satisfies BetterAuthPlugin;
