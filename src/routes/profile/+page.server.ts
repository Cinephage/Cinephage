import type { PageServerLoad } from './$types.js';
import { getAdminCount } from '#lib/server/auth/admin-bootstrap.js';
import { hasLocalPassword } from '#lib/server/auth/local-login.js';
import { getOidcLoginOptions } from '#lib/server/auth/oidc-config.js';
import { findOidcSubjectForUser } from '#lib/server/auth/oidcSignIn.js';

export const load: PageServerLoad = async ({ locals, url }) => {
	const isOnlyAdmin = locals.user?.role === 'admin' ? (await getAdminCount()) <= 1 : false;
	// Plex- or SSO-only accounts have no password to change.
	const hasPassword = locals.user ? await hasLocalPassword(locals.user.id) : true;

	const [oidcOptions, oidcSubject] = await Promise.all([
		getOidcLoginOptions().catch(() => null),
		locals.user ? findOidcSubjectForUser(locals.user.id) : Promise.resolve(null)
	]);

	return {
		isOnlyAdmin,
		hasPassword,
		twoFactorEnabled: locals.user?.twoFactorEnabled === true,
		// Shown when SSO is configured, or when the account is still linked to it.
		sso:
			oidcOptions || oidcSubject
				? {
						buttonLabel: oidcOptions?.buttonLabel ?? null,
						available: oidcOptions !== null,
						linked: oidcSubject !== null
					}
				: null,
		ssoResult: url.searchParams.get('oidc'),
		ssoError: url.searchParams.get('oidc_error')
	};
};
