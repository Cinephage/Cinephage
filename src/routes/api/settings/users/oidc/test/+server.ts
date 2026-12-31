/**
 * POST /api/settings/users/oidc/test -> { success, issuer, userinfo }
 *
 * Runs discovery against the configured provider, so a wrong issuer or an
 * unreachable host is reported here instead of at the first sign-in attempt.
 * The cached discovery is dropped first: the admin is testing what they just
 * saved, not what a previous sign-in happened to load.
 *
 * Auth: admin only.
 */

import type { RequestHandler } from './$types.js';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { getOidcConfig, isOidcUsable } from '#lib/server/auth/oidc-config.js';
import { getProviderConfiguration, resetOidcDiscoveryCache } from '#lib/server/auth/oidc-client.js';

/** Check the saved single sign-on settings with the provider. */
export const POST: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;

	const config = await getOidcConfig();
	if (!isOidcUsable(config)) {
		return Response.json(
			{ success: false, code: 'incomplete', error: 'Set the issuer URL and client ID first.' },
			{ status: 400 }
		);
	}

	resetOidcDiscoveryCache();
	try {
		const metadata = (await getProviderConfiguration(config)).serverMetadata();
		return Response.json({
			success: true,
			issuer: metadata.issuer,
			userinfo: Boolean(metadata.userinfo_endpoint)
		});
	} catch (error) {
		return Response.json(
			{
				success: false,
				code: 'unreachable',
				error: error instanceof Error ? error.message : String(error)
			},
			{ status: 502 }
		);
	}
};
