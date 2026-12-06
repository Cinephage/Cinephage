/**
 * "Sign in with OpenID Connect" as a better-auth plugin.
 *
 *   GET  {AUTH_BASE_PATH}/oidc/authorize?rememberMe=1   -> 302 to the provider
 *   GET  {AUTH_BASE_PATH}/oidc/authorize?mode=link      -> 302 to the provider (signed in)
 *   GET  {AUTH_BASE_PATH}/oidc/callback?code&state      -> 302 to / (or /profile when linking)
 *   POST {AUTH_BASE_PATH}/oidc/unlink                   -> { status: 'unlinked' }
 *
 * state, nonce and the PKCE verifier live in a short-lived signed cookie.
 * The callback validates the ID token, decides the local account
 * (oidcSignIn.ts), applies the mapped role and issues an ordinary
 * better-auth session - so bans, session revocation and cookie handling
 * behave exactly as for password sign-in.
 *
 * Failures never render a JSON error page: the callback redirects back to
 * /login?oidc_error=<code> (or /profile?oidc_error=<code>) for the UI to show.
 */

import { z } from 'zod';
import type { BetterAuthPlugin } from 'better-auth';
import { APIError, createAuthEndpoint, getSessionFromCtx } from 'better-auth/api';
import { setSessionCookie } from 'better-auth/cookies';
import { createChildLogger } from '#lib/logging/index.js';
import { getAdminCount } from './admin-bootstrap.js';
import { getOidcConfig, isOidcUsable } from './oidc-config.js';
import {
	buildAuthorizationRequest,
	exchangeCallback,
	getProviderConfiguration,
	type OidcFlowSecrets
} from './oidc-client.js';
import {
	OIDC_PROVIDER_ID,
	findUserIdBySubject,
	readOidcIdentity,
	resolveOidcRole,
	resolveOidcSignIn,
	type OidcIdentity,
	type OidcRole
} from './oidcSignIn.js';
import { runTrustedProvisioning } from './provisioning.js';
import { isSetupComplete } from './setup.js';
import { withBase } from '#lib/paths.js';

const logger = createChildLogger({ module: 'OidcSignIn', logDomain: 'auth' });

const FLOW_COOKIE = 'oidc_flow';
const FLOW_MAX_AGE_SECONDS = 600;

/** Values of the `oidc_error` query parameter the login/profile pages understand. */
export const OIDC_SIGN_IN_ERRORS = {
	unavailable: 'unavailable',
	expired: 'expired',
	provider: 'provider',
	denied: 'denied',
	noAccess: 'no-access',
	notLinked: 'not-linked',
	linkRequired: 'link-required',
	accountUnavailable: 'account-unavailable',
	banned: 'banned',
	alreadyLinked: 'already-linked',
	linkedElsewhere: 'linked-elsewhere'
} as const;
type OidcErrorCode = (typeof OIDC_SIGN_IN_ERRORS)[keyof typeof OIDC_SIGN_IN_ERRORS];

interface FlowState extends OidcFlowSecrets {
	mode: 'sign-in' | 'link';
	rememberMe: boolean;
	/** The signed-in user starting a link; re-checked at the callback. */
	linkUserId?: string;
}

const flowStateSchema = z.object({
	state: z.string().min(1),
	nonce: z.string().min(1),
	codeVerifier: z.string().min(1),
	mode: z.enum(['sign-in', 'link']),
	rememberMe: z.boolean(),
	linkUserId: z.string().optional()
});

function isSsoImage(image: string | null | undefined): boolean {
	// Self-uploaded avatars are stored as the relative /api/user/avatar/<id>
	// route; an absolute URL can only have come from this sign-in.
	return typeof image === 'string' && /^https?:\/\//i.test(image);
}

async function loadUsableConfig() {
	try {
		if (!(await isSetupComplete())) return null;
		const config = await getOidcConfig();
		return isOidcUsable(config) ? config : null;
	} catch (error) {
		// e.g. the stored secret no longer decrypts after a key change.
		logger.warn({ err: error }, '[OidcSignIn] Could not load the SSO configuration');
		return null;
	}
}

export const oidcAuth = () =>
	({
		id: 'oidc-auth',
		endpoints: {
			oidcAuthorize: createAuthEndpoint(
				'/oidc/authorize',
				{
					method: 'GET',
					query: z.object({
						mode: z.enum(['sign-in', 'link']).optional(),
						rememberMe: z.enum(['0', '1']).optional()
					})
				},
				async (ctx) => {
					const mode = ctx.query.mode ?? 'sign-in';
					const errorPage = mode === 'link' ? '/profile' : '/login';
					const fail = (code: OidcErrorCode) =>
						ctx.redirect(withBase(`${errorPage}?oidc_error=${encodeURIComponent(code)}`));

					const config = await loadUsableConfig();
					if (!config) throw fail(OIDC_SIGN_IN_ERRORS.unavailable);

					let linkUserId: string | undefined;
					if (mode === 'link') {
						const session = await getSessionFromCtx(ctx);
						if (!session) throw ctx.redirect(withBase('/login'));
						linkUserId = session.user.id;
					}

					let request;
					try {
						request = await buildAuthorizationRequest(await getProviderConfiguration(config));
					} catch (error) {
						logger.warn({ err: error }, '[OidcSignIn] Provider discovery failed');
						throw fail(OIDC_SIGN_IN_ERRORS.provider);
					}

					const flow: FlowState = {
						...request.secrets,
						mode,
						rememberMe: ctx.query.rememberMe === '1',
						linkUserId
					};
					const cookie = ctx.context.createAuthCookie(FLOW_COOKIE, {
						maxAge: FLOW_MAX_AGE_SECONDS
					});
					await ctx.setSignedCookie(
						cookie.name,
						JSON.stringify(flow),
						ctx.context.secret,
						cookie.attributes
					);
					throw ctx.redirect(request.url.toString());
				}
			),

			oidcCallback: createAuthEndpoint(
				'/oidc/callback',
				{
					method: 'GET',
					query: z
						.object({
							code: z.string().optional(),
							state: z.string().optional(),
							error: z.string().optional(),
							error_description: z.string().optional()
						})
						.passthrough()
				},
				async (ctx) => {
					const cookie = ctx.context.createAuthCookie(FLOW_COOKIE);
					const raw = await ctx.getSignedCookie(cookie.name, ctx.context.secret);
					// Single use: clear it whatever happens next.
					ctx.setCookie(cookie.name, '', { ...cookie.attributes, maxAge: 0 });

					let flow: FlowState | null = null;
					if (raw) {
						try {
							const parsed = flowStateSchema.safeParse(JSON.parse(raw));
							flow = parsed.success ? parsed.data : null;
						} catch {
							flow = null;
						}
					}

					const errorPage = flow?.mode === 'link' ? '/profile' : '/login';
					const fail = (code: OidcErrorCode) =>
						ctx.redirect(withBase(`${errorPage}?oidc_error=${encodeURIComponent(code)}`));

					if (!flow) throw fail(OIDC_SIGN_IN_ERRORS.expired);
					if (ctx.query.error) {
						logger.info(
							{ error: ctx.query.error, description: ctx.query.error_description },
							'[OidcSignIn] Provider returned an error'
						);
						// Only a refusal by the user (or a policy) is "denied"; anything
						// else is a provider-side misconfiguration.
						throw fail(
							ctx.query.error === 'access_denied'
								? OIDC_SIGN_IN_ERRORS.denied
								: OIDC_SIGN_IN_ERRORS.provider
						);
					}

					const config = await loadUsableConfig();
					if (!config) throw fail(OIDC_SIGN_IN_ERRORS.unavailable);

					let identity: OidcIdentity | null;
					try {
						const provider = await getProviderConfiguration(config);
						const query = new URLSearchParams();
						for (const [key, value] of Object.entries(ctx.query)) {
							if (typeof value === 'string') query.set(key, value);
						}
						const claims = await exchangeCallback(provider, query, flow);
						identity = readOidcIdentity(claims, config.groupsClaim);
					} catch (error) {
						logger.warn({ err: error }, '[OidcSignIn] Code exchange or token validation failed');
						throw fail(OIDC_SIGN_IN_ERRORS.provider);
					}
					if (!identity) throw fail(OIDC_SIGN_IN_ERRORS.provider);

					if (flow.mode === 'link') {
						const session = await getSessionFromCtx(ctx);
						if (!session || session.user.id !== flow.linkUserId) {
							throw fail(OIDC_SIGN_IN_ERRORS.expired);
						}
						if (!resolveOidcRole(identity.groups, config.roleMappings)) {
							throw fail(OIDC_SIGN_IN_ERRORS.noAccess);
						}
						const owner = await findUserIdBySubject(identity.sub);
						if (owner && owner !== session.user.id) {
							throw fail(OIDC_SIGN_IN_ERRORS.linkedElsewhere);
						}
						if (!owner) {
							const accounts = await ctx.context.internalAdapter.findAccounts(session.user.id);
							if (accounts.some((row) => row.providerId === OIDC_PROVIDER_ID)) {
								throw fail(OIDC_SIGN_IN_ERRORS.alreadyLinked);
							}
							await ctx.context.internalAdapter.createAccount({
								userId: session.user.id,
								providerId: OIDC_PROVIDER_ID,
								accountId: identity.sub
							});
							logger.info({ userId: session.user.id }, '[OidcSignIn] Linked account');
						}
						throw ctx.redirect(withBase('/profile?oidc=linked'));
					}

					const decision = await resolveOidcSignIn(identity, config);
					let userId: string;
					let role: OidcRole;
					switch (decision.outcome) {
						case 'existing':
							userId = decision.userId;
							role = decision.role;
							break;
						case 'provision': {
							role = decision.role;
							try {
								userId = await runTrustedProvisioning('oidc', async () => {
									const created = await ctx.context.internalAdapter.createUser(
										{
											email: decision.email,
											name: decision.username,
											username: decision.username,
											displayUsername: decision.username,
											role: decision.role,
											image: identity.picture
										},
										{ method: OIDC_PROVIDER_ID }
									);
									// No credential account: an SSO-provisioned account has
									// no local password. An admin password reset creates one.
									await ctx.context.internalAdapter.createAccount({
										userId: created.id,
										providerId: OIDC_PROVIDER_ID,
										accountId: identity.sub
									});
									return created.id;
								});
							} catch (error) {
								// e.g. the username policy hook or a unique-email race.
								logger.warn({ err: error }, '[OidcSignIn] Account creation failed');
								throw fail(OIDC_SIGN_IN_ERRORS.accountUnavailable);
							}
							logger.info({ userId, role }, '[OidcSignIn] Created account for new SSO user');
							break;
						}
						case 'no-access':
							throw fail(OIDC_SIGN_IN_ERRORS.noAccess);
						case 'not-linked':
							throw fail(OIDC_SIGN_IN_ERRORS.notLinked);
						case 'link-required':
							throw fail(OIDC_SIGN_IN_ERRORS.linkRequired);
						case 'account-unavailable':
							throw fail(OIDC_SIGN_IN_ERRORS.accountUnavailable);
					}

					let user = await ctx.context.internalAdapter.findUserById(userId);
					if (!user) throw fail(OIDC_SIGN_IN_ERRORS.notLinked);

					const updates: Record<string, unknown> = {};
					const currentRole = (user as { role?: string }).role;
					if (decision.outcome === 'existing' && config.syncRole && currentRole !== role) {
						if (currentRole === 'admin' && (await getAdminCount()) <= 1) {
							logger.warn(
								{ userId },
								'[OidcSignIn] Groups map the only admin to user; keeping admin'
							);
						} else {
							updates.role = role;
						}
					}
					const currentImage = user.image ?? null;
					if (
						identity.picture !== currentImage &&
						(currentImage === null || isSsoImage(currentImage))
					) {
						updates.image = identity.picture;
					}
					if (Object.keys(updates).length > 0) {
						user = await ctx.context.internalAdapter.updateUser(userId, updates);
						if (updates.role !== undefined) {
							// Sessions are DB-checked per request, so this makes the
							// role change take effect everywhere at once.
							await ctx.context.internalAdapter.deleteUserSessions(userId);
							logger.info(
								{ userId, from: currentRole, to: updates.role },
								'[OidcSignIn] Role synced from groups'
							);
						}
					}

					// The admin plugin's session.create.before hook refuses banned
					// accounts here, same as password sign-in.
					const dontRememberMe = !flow.rememberMe;
					let session;
					try {
						session = await ctx.context.internalAdapter.createSession(user.id, dontRememberMe);
					} catch (error) {
						if (error instanceof APIError) throw fail(OIDC_SIGN_IN_ERRORS.banned);
						throw error;
					}
					await setSessionCookie(ctx, { session, user }, dontRememberMe);

					logger.info({ userId: user.id }, '[OidcSignIn] Signed in');
					throw ctx.redirect(withBase('/'));
				}
			),

			oidcUnlink: createAuthEndpoint('/oidc/unlink', { method: 'POST' }, async (ctx) => {
				const session = await getSessionFromCtx(ctx);
				if (!session) throw new APIError('UNAUTHORIZED');

				const accounts = await ctx.context.internalAdapter.findAccounts(session.user.id);
				const link = accounts.find((row) => row.providerId === OIDC_PROVIDER_ID);
				if (!link) return ctx.json({ status: 'unlinked' });

				// Never strand an account with no way back in.
				if (!accounts.some((row) => row.providerId === 'credential')) {
					throw new APIError('CONFLICT', {
						code: 'OIDC_LAST_SIGN_IN_METHOD',
						message: 'Set a password before unlinking single sign-on.'
					});
				}
				await ctx.context.internalAdapter.deleteAccount(link.id);
				logger.info({ userId: session.user.id }, '[OidcSignIn] Unlinked account');
				return ctx.json({ status: 'unlinked' });
			})
		},
		rateLimit: [
			// The global limiter (5 / 15 min) is sized for password guessing;
			// one SSO round trip costs one hit on each of these.
			{
				pathMatcher: (path: string) => path === '/oidc/authorize' || path === '/oidc/callback',
				window: 900,
				max: 60
			}
		]
	}) satisfies BetterAuthPlugin;
