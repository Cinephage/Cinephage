/**
 * "Pair a TV" as a better-auth plugin (device-code flow).
 *
 *   POST {AUTH_BASE_PATH}/device-pairing/start    -> { code, pollToken, expiresAt }
 *   POST {AUTH_BASE_PATH}/device-pairing/approve  { code }   (signed-in user)
 *   POST {AUTH_BASE_PATH}/device-pairing/poll     { pollToken }
 *        -> { status: 'pending' | 'approved' | 'expired' | 'invalid' }
 *
 * Approval binds the signed-in user; the poll consumes the record once and
 * issues an ordinary better-auth session + cookie, so bans, session revocation
 * and sign-out behave like any other login. Secrets stay out of any response
 * except the poll token handed to the TV that created the pairing.
 */

import { z } from 'zod';
import type { BetterAuthPlugin } from 'better-auth';
import { APIError, createAuthEndpoint, getSessionFromCtx } from 'better-auth/api';
import { issueSession } from '#lib/server/identity/provision.js';
import {
	approveDevicePairing,
	pollDevicePairing,
	startDevicePairing,
	PairingCapacityError
} from './device-pairing-store.js';

export const devicePairingAuth = () =>
	({
		id: 'device-pairing',
		endpoints: {
			devicePairingStart: createAuthEndpoint(
				'/device-pairing/start',
				{ method: 'POST' },
				async (ctx) => {
					try {
						const started = startDevicePairing();
						return ctx.json({
							code: started.code,
							pollToken: started.pollToken,
							expiresAt: new Date(started.expiresAt).toISOString()
						});
					} catch (error) {
						if (error instanceof PairingCapacityError) {
							throw new APIError('TOO_MANY_REQUESTS', {
								code: 'PAIRING_BUSY',
								message: error.message
							});
						}
						throw error;
					}
				}
			),
			devicePairingApprove: createAuthEndpoint(
				'/device-pairing/approve',
				{
					method: 'POST',
					body: z.object({ code: z.string().min(4).max(16) })
				},
				async (ctx) => {
					const session = await getSessionFromCtx(ctx);
					if (!session) {
						throw new APIError('UNAUTHORIZED', {
							code: 'PAIRING_AUTH_REQUIRED',
							message: 'Sign in before approving a device pairing code.'
						});
					}
					const result = approveDevicePairing(ctx.body.code, session.user.id);
					if (result === 'invalid') {
						throw new APIError('BAD_REQUEST', {
							code: 'PAIRING_INVALID',
							message: 'Pairing code is invalid. Check the code shown on the device.'
						});
					}
					if (result === 'expired') {
						throw new APIError('BAD_REQUEST', {
							code: 'PAIRING_EXPIRED',
							message: 'Pairing code expired. Start a new pairing on the device.'
						});
					}
					return ctx.json({ status: 'approved' });
				}
			),
			devicePairingPoll: createAuthEndpoint(
				'/device-pairing/poll',
				{
					method: 'POST',
					body: z.object({ pollToken: z.string().min(10).max(200) })
				},
				async (ctx) => {
					const result = pollDevicePairing(ctx.body.pollToken);
					if (result.status !== 'approved') {
						return ctx.json({ status: result.status });
					}
					await issueSession(ctx, result.userId, true);
					return ctx.json({ status: 'approved' });
				}
			)
		},
		rateLimit: [
			{ pathMatcher: (path: string) => path === '/device-pairing/start', window: 900, max: 30 },
			{ pathMatcher: (path: string) => path === '/device-pairing/approve', window: 600, max: 60 },
			{ pathMatcher: (path: string) => path === '/device-pairing/poll', window: 600, max: 600 }
		]
	}) satisfies BetterAuthPlugin;
