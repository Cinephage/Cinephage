import { redirect } from '@sveltejs/kit';
import { cookieName } from '#lib/paraglide/runtime.js';
import { resolveAppVersion } from '#lib/server/version.js';
import type { PageServerLoad } from './$types';

const LANGUAGE_CHECKED_COOKIE = 'cinephage-setup-language';

/**
 * Cookies outlive an install, and every port of a host shares them. A language
 * left by an earlier install is forgotten once, so that a new one opens in the
 * language of the browser; one picked on the page after that is kept.
 */
export const load: PageServerLoad = ({ cookies, url }) => {
	if (!cookies.get(LANGUAGE_CHECKED_COOKIE)) {
		cookies.set(LANGUAGE_CHECKED_COOKIE, '1', {
			path: '/',
			sameSite: 'lax',
			maxAge: 60 * 60
		});
		if (cookies.get(cookieName)) {
			cookies.delete(cookieName, { path: '/' });
			redirect(302, url.pathname);
		}
	}
	return { version: resolveAppVersion() };
};
