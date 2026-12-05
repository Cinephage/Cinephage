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
 * Auth: admin only.
 */

import type { RequestHandler } from './$types.js';
import { z } from 'zod';
import { parseBody } from '#lib/server/api/validate.js';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import {
	getOidcPublicConfig,
	getOidcSettingsView,
	oidcPolicySchema,
	saveOidcConfig
} from '#lib/server/auth/oidc-config.js';
import { resetOidcDiscoveryCache } from '#lib/server/auth/oidc-client.js';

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

const updateSchema = oidcPolicySchema.extend({
	issuerUrl: issuerSchema.optional(),
	clientId: z.string().trim().max(512).optional(),
	clientSecret: z.string().max(4096).optional(),
	buttonLabel: z.string().trim().max(64).optional()
});

export const GET: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;

	return Response.json({ success: true, ...(await getOidcSettingsView()) });
};

export const PUT: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;

	const body = await parseBody(event.request, updateSchema);
	const { envLocked } = await getOidcPublicConfig();
	for (const field of envLocked) delete body[field];

	await saveOidcConfig(body);
	resetOidcDiscoveryCache();
	return Response.json({ success: true, ...(await getOidcSettingsView()) });
};
