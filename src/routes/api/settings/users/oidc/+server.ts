/**
 * Single sign-on (OpenID Connect) settings.
 *
 * GET /api/settings/users/oidc  -> { settings, callbackUrl }
 * PUT /api/settings/users/oidc  { ...policy, issuerUrl?, clientId?, clientSecret?, buttonLabel? }
 *
 * The client secret is never returned, only whether one is set. On PUT an
 * omitted clientSecret keeps the stored one and '' clears it. Fields set by
 * OIDC_* env vars are reported in `envLocked` and ignored on save.
 *
 * A save is refused with 400 when it would leave an enabled sign-in without an
 * issuer or client ID, and with 409 when hiding the password form would leave
 * no admin able to sign in without SSO (see saveOidcConfig).
 *
 * Auth: admin only.
 */

import type { RequestHandler } from './$types.js';
import { z } from 'zod';
import { parseBody } from '#lib/server/api/validate.js';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import {
	getOidcPublicConfig,
	getOidcSettingsView,
	oidcPolicyUpdateSchema,
	OidcSettingsError,
	saveOidcConfig,
	type OidcSettingsErrorCode
} from '#lib/server/auth/oidc-config.js';
import { resetOidcDiscoveryCache } from '#lib/server/auth/oidc-client.js';

/** A refused save is an instruction, not a server fault: 400 to fix a field, 409 to fix the account. */
const SAVE_REFUSALS: Record<OidcSettingsErrorCode, { status: number; error: string }> = {
	incomplete: {
		status: 400,
		error: 'Set the issuer URL and client ID before enabling single sign-on.'
	},
	'no-admin-password': {
		status: 409,
		error:
			'Give an administrator account a password first: with the password form hidden, an outage at the provider would lock everyone out.'
	},
	lockout: {
		status: 409,
		error:
			'An administrator signs in only through single sign-on. Give that account a password, or another admin a password, before turning it off.'
	}
};

const issuerSchema = z
	.string()
	.trim()
	.max(2048)
	.refine((value) => {
		if (value === '') return true;
		try {
			const url = new URL(value);
			return url.protocol === 'https:' || url.protocol === 'http:';
		} catch {
			return false;
		}
	}, 'Issuer URL must be an http(s) URL');

const updateSchema = oidcPolicyUpdateSchema.extend({
	issuerUrl: issuerSchema.optional(),
	clientId: z.string().trim().max(512).optional(),
	clientSecret: z.string().max(4096).optional(),
	buttonLabel: z.string().trim().max(64).optional()
});

/** The single sign-on (OIDC) settings. */
export const GET: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;

	return Response.json({ success: true, ...(await getOidcSettingsView()) });
};

/** Change the single sign-on (OIDC) settings. */
export const PUT: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;

	const body = await parseBody(event.request, updateSchema);
	const { envLocked } = await getOidcPublicConfig();
	for (const field of envLocked) delete body[field];

	let strandedUsers: number;
	try {
		({ strandedUsers } = await saveOidcConfig(body));
	} catch (error) {
		if (error instanceof OidcSettingsError) {
			const refusal = SAVE_REFUSALS[error.code];
			return Response.json(
				{
					success: false,
					// One canonical code for every lockout refusal, whichever
					// surface produced it.
					code: error.code === 'lockout' ? 'IDENTITY_LOCKOUT' : error.code,
					error: refusal.error
				},
				{ status: refusal.status }
			);
		}
		throw error;
	}
	resetOidcDiscoveryCache();
	return Response.json({ success: true, strandedUsers, ...(await getOidcSettingsView()) });
};
