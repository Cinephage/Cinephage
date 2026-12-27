import type { Handle } from '@sveltejs/kit/hooks';
import { createChildLogger } from '#lib/logging/index.js';
import { getSystemSettingsService } from '#lib/server/settings/SystemSettingsService.js';
import { isTrustedOrigin, toOrigin } from '#lib/server/utils/origin.js';

const logger = createChildLogger({ module: 'OriginGuard', logDomain: 'auth' });

/** Anyone can send a foreign Origin, so refusals must not be able to flood the log. */
const REFUSAL_LOG_INTERVAL_MS = 10_000;
let lastRefusalLoggedAt = -Infinity;

/** The External URL is set by an admin and Better Auth trusts it already. */
async function isExternalUrlOrigin(origin: string): Promise<boolean> {
	try {
		const externalUrl = await getSystemSettingsService().getExternalUrl();
		return externalUrl !== null && toOrigin(externalUrl) === origin;
	} catch {
		// Database not ready yet: only the environment counts.
		return false;
	}
}

function refuse(method: string, path: string, origin: string, serverOrigin: string): Response {
	const now = Date.now();
	if (now - lastRefusalLoggedAt >= REFUSAL_LOG_INTERVAL_MS) {
		lastRefusalLoggedAt = now;
		logger.warn(
			{ method, path, browserOrigin: origin, serverOrigin },
			'Refused a change: the address in the browser is not the one the server sees. If it is an address of this instance, set ORIGIN to it (or add it to BETTER_AUTH_TRUSTED_ORIGINS) and restart'
		);
	}

	const message =
		`Cinephage does not accept changes from ${origin}. ` +
		'If this is the address you use, set ORIGIN to it and restart Cinephage.';
	// `error` is what the API client shows, `message` what Better Auth's client shows.
	return Response.json(
		{ success: false, error: message, message, code: 'ORIGIN_NOT_TRUSTED' },
		{ status: 403 }
	);
}

/**
 * CSRF check on every unsafe request.
 *
 * SvelteKit's built-in csrf.trustedOrigins uses Array.includes() (exact match
 * only) and reads no setting, so it is disabled in vite.config.ts and the
 * check is done here, against the environment and the External URL.
 */
export const originGuard: Handle = async ({ event, resolve }) => {
	const method = event.request.method.toUpperCase();
	if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
		return resolve(event);
	}

	// Origin is browser-set and present on every cross-origin unsafe request,
	// whatever the body type. Checking only form submissions left JSON and
	// bodyless endpoints open to a sibling-subdomain page (same-site, so
	// SameSite cookies are still sent) and left sign-in open to login CSRF.
	// A missing Origin means a non-browser client (curl, an arr app, a
	// webhook), which carries no ambient browser credential to abuse.
	const requestOrigin = event.request.headers.get('origin');
	const serverOrigin = event.url.origin;

	if (
		!requestOrigin ||
		requestOrigin === serverOrigin ||
		isTrustedOrigin(requestOrigin) ||
		(await isExternalUrlOrigin(requestOrigin))
	) {
		return resolve(event);
	}

	return refuse(method, event.url.pathname, requestOrigin, serverOrigin);
};
