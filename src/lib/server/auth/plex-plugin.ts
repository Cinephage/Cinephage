/**
 * "Sign in with Plex" as a better-auth plugin.
 *
 *   POST {AUTH_BASE_PATH}/plex/pin      -> { handle, authUrl, expiresAt }
 *   POST {AUTH_BASE_PATH}/plex/sign-in  { handle, rememberMe? }
 *        -> { status: 'pending' } | { status: 'expired' } | { status: 'signed-in' }
 *
 * The browser opens authUrl (Plex's own approval page) in a popup and
 * polls /plex/sign-in with the opaque handle. Once Plex reports the PIN
 * approved, this server reads the account identity with the token, drops
 * the token, decides the local account (plexSignIn.ts) and issues an
 * ordinary better-auth session - so bans, session revocation and cookie
 * handling behave exactly as for password sign-in.
 *
 * The session and the account creation are not spelled out here: both go
 * through identity/provision.ts so every provider shares one seam.
 */

import { z } from 'zod';
import type { BetterAuthPlugin } from 'better-auth';
import { APIError, createAuthEndpoint } from 'better-auth/api';
import { createChildLogger } from '#lib/logging/index.js';
import { plexPinService } from '#lib/server/identity/providers/plexPins.js';
import { fetchPlexAccount } from '#lib/server/identity/providers/plexTv.js';
import { mediaServerLinkService } from '#lib/server/mediaServerLink/MediaServerLinkService.js';
import {
	createProvisionedUser,
	issueSession,
	linkIdentity
} from '#lib/server/identity/provision.js';
import { PendingCapacityError } from '#lib/server/identity/pending.js';
import { IDENTITY_ERROR_CODES } from '#lib/server/identity/types.js';
import { resolvePlexSignIn } from './plexSignIn.js';
import { isSetupComplete } from './setup.js';

const logger = createChildLogger({ module: 'PlexSignIn', logDomain: 'auth' });

export const PLEX_SIGN_IN_ERROR_CODES = {
	unavailable: IDENTITY_ERROR_CODES.unavailable,
	noAccess: IDENTITY_ERROR_CODES.noAccess,
	notLinked: IDENTITY_ERROR_CODES.notLinked,
	accountUnavailable: IDENTITY_ERROR_CODES.accountUnavailable,
	ambiguous: IDENTITY_ERROR_CODES.ambiguous,
	upstream: IDENTITY_ERROR_CODES.upstream,
	rateLimited: IDENTITY_ERROR_CODES.rateLimited
} as const;

function refuse(
	status: 'FORBIDDEN' | 'CONFLICT' | 'BAD_GATEWAY' | 'TOO_MANY_REQUESTS',
	code: string,
	message: string
) {
	return new APIError(status, { code, message });
}

async function assertAvailable(): Promise<void> {
	if (!(await isSetupComplete()) || !(await mediaServerLinkService.hasPlexSignInServer())) {
		throw refuse('FORBIDDEN', IDENTITY_ERROR_CODES.unavailable, 'Plex sign-in is not available.');
	}
}

export const plexAuth = () =>
	({
		id: 'plex-auth',
		endpoints: {
			plexCreatePin: createAuthEndpoint('/plex/pin', { method: 'POST' }, async (ctx) => {
				await assertAvailable();
				try {
					const pin = await plexPinService.create({ kind: 'sign-in' });
					return ctx.json(pin);
				} catch (error) {
					if (error instanceof PendingCapacityError) {
						throw refuse(
							'TOO_MANY_REQUESTS',
							IDENTITY_ERROR_CODES.rateLimited,
							'Too many sign-in attempts in flight. Try again shortly.'
						);
					}
					logger.warn({ err: error }, '[PlexSignIn] PIN creation failed');
					throw refuse('BAD_GATEWAY', IDENTITY_ERROR_CODES.upstream, 'Could not reach Plex.');
				}
			}),

			plexSignIn: createAuthEndpoint(
				'/plex/sign-in',
				{
					method: 'POST',
					body: z.object({
						handle: z.string().min(1).max(128),
						rememberMe: z.boolean().optional()
					})
				},
				async (ctx) => {
					await assertAvailable();

					let poll;
					try {
						poll = await plexPinService.poll(ctx.body.handle, { kind: 'sign-in' });
					} catch (error) {
						logger.warn({ err: error }, '[PlexSignIn] PIN poll failed');
						throw refuse('BAD_GATEWAY', IDENTITY_ERROR_CODES.upstream, 'Could not reach Plex.');
					}
					if (poll.outcome !== 'authorized') {
						return ctx.json({ status: poll.outcome });
					}

					// Identity only: the token is not stored anywhere.
					let account;
					try {
						account = await fetchPlexAccount(poll.authToken);
					} catch (error) {
						logger.warn({ err: error }, '[PlexSignIn] Account lookup failed');
						throw refuse('BAD_GATEWAY', IDENTITY_ERROR_CODES.upstream, 'Could not reach Plex.');
					}
					if (!account) {
						return ctx.json({ status: 'expired' });
					}

					const decision = await resolvePlexSignIn(account);
					let userId: string;
					switch (decision.outcome) {
						case 'existing':
							userId = decision.userId;
							// A Plex account linked before identity rows existed is adopted
							// here, so every later sign-in goes through one identity store.
							await linkIdentity(userId, 'plex', account.id);
							break;
						case 'provision': {
							userId = await createProvisionedUser(
								ctx,
								{
									providerId: 'plex',
									subject: account.id,
									username: decision.username,
									email: decision.email,
									serverAccess: decision.servers.map((server) => ({
										serverId: server.serverId,
										serverUserId: account.id,
										serverUsername: server.serverUsername
									}))
								},
								{
									outcome: 'provision',
									username: decision.username,
									email: decision.email,
									role: 'user'
								}
							);
							for (const server of decision.servers) {
								await mediaServerLinkService.linkValidatedServerUser(
									userId,
									server.serverId,
									account.id,
									server.serverUsername
								);
							}
							logger.info(
								{ userId, plexAccountId: account.id },
								'[PlexSignIn] Created account for new Plex user'
							);
							break;
						}
						case 'no-access':
							throw refuse(
								'FORBIDDEN',
								IDENTITY_ERROR_CODES.noAccess,
								'This Plex account does not have access to the Plex server.'
							);
						case 'not-linked':
							throw refuse(
								'FORBIDDEN',
								IDENTITY_ERROR_CODES.notLinked,
								'This Plex account is not linked to a Cinephage account.'
							);
						case 'account-unavailable':
							throw refuse(
								'CONFLICT',
								IDENTITY_ERROR_CODES.accountUnavailable,
								'An account could not be created for this Plex user.'
							);
						case 'ambiguous':
							throw refuse(
								'CONFLICT',
								IDENTITY_ERROR_CODES.ambiguous,
								'This Plex account is linked to more than one Cinephage account.'
							);
						case 'server-error':
							throw refuse('BAD_GATEWAY', IDENTITY_ERROR_CODES.upstream, 'Could not reach Plex.');
					}

					await issueSession(ctx, userId, ctx.body.rememberMe === true);

					logger.info({ userId, plexAccountId: account.id }, '[PlexSignIn] Signed in');
					return ctx.json({ status: 'signed-in' });
				}
			)
		},
		rateLimit: [
			// Each attempt creates one PIN; polling needs a far looser bucket
			// (one request every ~2s for up to the PIN's lifetime).
			{ pathMatcher: (path: string) => path === '/plex/pin', window: 900, max: 15 },
			{ pathMatcher: (path: string) => path === '/plex/sign-in', window: 600, max: 600 }
		]
	}) satisfies BetterAuthPlugin;
