import type { Handle } from '@sveltejs/kit/hooks';
import { randomUUID } from 'node:crypto';
import { cookieName, locales } from '#lib/paraglide/runtime.js';
import { isLocalNetworkOrigin } from '#lib/server/utils/origin.js';
import { getBaseURL } from './secret.js';
import type { AuthSessionRecord, AuthSessionUser } from './auth.js';

/** Prefixes browsers require the `Secure` attribute for - see stripSecureCookiePrefix below. */
const SECURE_COOKIE_PREFIX = '__Secure-';
const HOST_COOKIE_PREFIX = '__Host-';

function createSupportId(): string {
	return randomUUID().split('-')[0] ?? randomUUID();
}

/**
 * Seed the interface-theme cookie from the saved account preference on
 * browsers that don't have one yet, so the theme follows the account
 * across devices. The anti-flash script in app.html prefers the cookie
 * over localStorage. Lookups go through a short-lived cache: this runs on
 * every authenticated request, and the preference changes rarely.
 */
const THEME_COOKIE = 'cinephage-theme';
const themeCache = new Map<string, { value: string | null; expiresAt: number }>();
const THEME_CACHE_TTL_MS = 60_000;

async function resolveAccountTheme(userId: string): Promise<string | null> {
	const cached = themeCache.get(userId);
	if (cached && cached.expiresAt > Date.now()) {
		return cached.value;
	}

	let value: string | null = null;
	try {
		const { getUserPreference } = await import('#lib/server/preferences/user-preferences.js');
		const preference = await getUserPreference(userId, 'theme');
		value = typeof preference === 'string' ? preference : null;
	} catch {
		// Preference storage unavailable (fresh DB, tests) - fall through to null.
	}

	themeCache.set(userId, { value, expiresAt: Date.now() + THEME_CACHE_TTL_MS });
	return value;
}

async function seedThemeCookie(event: Parameters<Handle>[0]['event']): Promise<void> {
	if (event.cookies.get(THEME_COOKIE) || !event.locals.user) {
		return;
	}

	const savedTheme = await resolveAccountTheme(event.locals.user.id);
	if (savedTheme) {
		event.cookies.set(THEME_COOKIE, savedTheme, {
			path: '/',
			sameSite: 'lax',
			maxAge: 60 * 60 * 24 * 365
		});
	}
}

/**
 * Keep session.lastActiveAt and user.lastActiveAt roughly current without
 * writing to the DB on every single authenticated request. Both columns are
 * written together: the session-scoped one powers the per-device list on the
 * profile page, and the user-scoped one survives that session being revoked
 * (revocation hard-deletes the row; see DELETE /api/user/sessions), so the
 * admin users list can still show when an account with no sessions left was
 * last used.
 */
const LAST_ACTIVE_CACHE_TTL_MS = 60_000;
const lastActiveCache = new Map<string, number>();

async function touchLastActive(event: Parameters<Handle>[0]['event']): Promise<void> {
	const sessionId = event.locals.session?.id;
	const userId = event.locals.user?.id;
	if (!sessionId || !userId) {
		return;
	}

	const lastWrite = lastActiveCache.get(sessionId);
	const now = Date.now();
	if (lastWrite && now - lastWrite < LAST_ACTIVE_CACHE_TTL_MS) {
		return;
	}
	lastActiveCache.set(sessionId, now);

	try {
		const { db } = await import('#lib/server/db/index.js');
		const { session: sessionTable, user: userTable } = await import('#lib/server/db/schema.js');
		const { eq } = await import('drizzle-orm');
		const timestamp = new Date().toISOString();
		await Promise.all([
			db
				.update(sessionTable)
				.set({ lastActiveAt: timestamp })
				.where(eq(sessionTable.id, sessionId)),
			db.update(userTable).set({ lastActiveAt: timestamp }).where(eq(userTable.id, userId))
		]);
	} catch {
		// Non-critical: last-active is a convenience field, never block the request on it.
	}
}

/**
 * Populate event.locals from a resolved Better Auth session.
 *
 * The session objects are assigned as-is (typed by auth.$Infer via
 * AuthSessionUser/AuthSessionRecord) - no shape normalization. Consumers
 * only read id/role/language, all plain strings in the inferred shape.
 */
function setAuthenticatedLocals(
	event: Parameters<Handle>[0]['event'],
	session: { user: AuthSessionUser; session: AuthSessionRecord },
	apiKey: string | null,
	apiKeyPermissions: Record<string, string[]> | null = null
): void {
	event.locals.user = session.user;
	event.locals.session = session.session;
	event.locals.apiKey = apiKey;
	event.locals.apiKeyPermissions = apiKeyPermissions;

	// Interface cookies (locale, theme) are meaningless to a non-browser,
	// API-key-authenticated client (Seerr/Qui/other *arr clients bridged via
	// the Sonarr/Radarr-compat API); skip seeding them entirely in that case.
	if (!apiKey) {
		// Seed the interface-locale cookie from the saved account preference on
		// browsers that don't have one yet, so the user's language follows them
		// across devices. Paraglide still owns locale negotiation once set.
		const savedLocale = session.user.language;
		if (savedLocale && locales.includes(savedLocale as never) && !event.cookies.get(cookieName)) {
			event.cookies.set(cookieName, savedLocale, {
				path: '/',
				// The page itself reads and changes it, unlike a session cookie.
				httpOnly: false,
				sameSite: 'lax',
				maxAge: 60 * 60 * 24 * 365
			});
		}

		// Defense in depth: never let a rejection here (expected or not)
		// escape as an unhandled rejection and take the process down.
		seedThemeCookie(event).catch(() => {});
	}

	touchLastActive(event).catch(() => {});
}

function clearAuthenticatedLocals(event: Parameters<Handle>[0]['event']): void {
	event.locals.user = null;
	event.locals.session = null;
	event.locals.device = null;
	event.locals.apiKey = null;
	event.locals.apiKeyPermissions = null;
}

/**
 * Remove the `__Secure-`/`__Host-` prefix from a cookie name, if present.
 * Mirrors better-auth's own (unexported) stripSecureCookiePrefix.
 */
function stripSecureCookiePrefix(cookieName: string): string {
	if (cookieName.startsWith(SECURE_COOKIE_PREFIX)) {
		return cookieName.slice(SECURE_COOKIE_PREFIX.length);
	}
	if (cookieName.startsWith(HOST_COOKIE_PREFIX)) {
		return cookieName.slice(HOST_COOKIE_PREFIX.length);
	}
	return cookieName;
}

/**
 * Cookie security is one rule, applied to every response.
 *
 * better-auth's `useSecureCookies` fixes BOTH the cookie NAME (`__Secure-`
 * prefix) and the `Secure` ATTRIBUTE from one startup value derived from the
 * configured base URL. A deployment that points External URL at an https
 * reverse proxy but is also reached directly over plain LAN HTTP therefore ends
 * up with two names for one session: the browser holds the plain
 * `cinephage.session_token` it was allowed to store, and better-auth looks only
 * for the prefixed one. Everything that passes raw request headers to
 * `auth.api` - the admin user page, per-session revoke, API-key listing and
 * regeneration, the media-server import, and the `/api/auth` catch-all the
 * browser's own admin calls go through - then answers UNAUTHORIZED: the user
 * page 500s, API keys render empty, and the Live TV page loses its key in the
 * same Promise.all (#720).
 *
 * So the NAME is constant (`useSecureCookies: false` in auth.ts, beside the
 * constant `cookiePrefix`) and only the ATTRIBUTE is decided per response,
 * from the request that actually arrived:
 *
 *  - https base URL, request not a direct plain-HTTP LAN call -> `Secure`;
 *  - direct plain-HTTP LAN call                              -> no `Secure`,
 *    and a prefixed name is normalised, because the browser cannot store it;
 *  - `BETTER_AUTH_DISABLE_SECURE_COOKIES=true`               -> never `Secure`.
 *
 * The `Secure` attribute is what actually stops a browser from sending the
 * cookie over plain HTTP. The `__Secure-` prefix is the belt to that braces -
 * and it is deliberately not re-added, because it is exactly what made the
 * cookie name follow the scheme.
 */

/**
 * The origin the request actually arrived on: the `Host` the client used, with
 * the scheme the socket or a forwarding proxy reported.
 *
 * Deliberately not `event.url.origin`: adapter-node can override that from the
 * `ORIGIN` environment variable, so a deployment that sets `ORIGIN` to its
 * https proxy URL would classify every direct LAN request as proxied and hand
 * the LAN browser a `Secure` cookie it silently drops.
 */
function requestOrigin(event: Parameters<Handle>[0]['event']): string | null {
	const host = event.request.headers.get('host');
	if (!host) return null;

	const protocolHeader = process.env.PROTOCOL_HEADER;
	const reported =
		(protocolHeader ? event.request.headers.get(protocolHeader) : null) ??
		event.request.headers.get('x-forwarded-proto') ??
		event.url.protocol;

	const protocol = reported.split(',')[0].trim().toLowerCase().replace(/:$/, '');
	return `${protocol === 'http' ? 'http' : 'https'}://${host}`;
}

/** A direct plain-HTTP request from a private/loopback/link-local address. */
function isConfidentlyLocalHttp(event: Parameters<Handle>[0]['event']): boolean {
	const origin = requestOrigin(event);
	return origin !== null && origin.startsWith('http://') && isLocalNetworkOrigin(origin);
}

/** Whether this request's cookies should carry `Secure`. */
export function shouldSecureCookies(event: Parameters<Handle>[0]['event']): boolean {
	if (process.env.BETTER_AUTH_DISABLE_SECURE_COOKIES === 'true') return false;
	if (!getBaseURL().startsWith('https://')) return false;
	return !isConfidentlyLocalHttp(event);
}

/**
 * Force one Set-Cookie header value into the shape this request needs:
 * `Secure` present or absent as decided above, and never a browser-rejected
 * `__Secure-`/`__Host-` name prefix. Case-insensitive on the attribute name;
 * every other attribute is left alone.
 */
function withSecureAttribute(value: string, secure: boolean): string {
	const parts = value.split(';').filter((part) => part.trim().toLowerCase() !== 'secure');
	const [nameValue, ...attributes] = parts;
	const eqIndex = nameValue.indexOf('=');
	if (eqIndex === -1) {
		return parts.join(';');
	}

	const name = stripSecureCookiePrefix(nameValue.slice(0, eqIndex));
	const rebuilt = [`${name}${nameValue.slice(eqIndex)}`, ...attributes];
	if (secure) {
		rebuilt.push(' Secure'); // attributes keep their leading space
	}
	return rebuilt.join(';');
}

/**
 * Apply this request's cookie security to a response. Returns the same
 * response object when nothing changes, so the common case allocates nothing.
 */
export function applyCookieSecurity(
	event: Parameters<Handle>[0]['event'],
	response: Response
): Response {
	const setCookies = response.headers.getSetCookie();
	if (setCookies.length === 0) {
		return response;
	}

	const secure = shouldSecureCookies(event);
	const rewritten = setCookies.map((cookie) => withSecureAttribute(cookie, secure));
	if (rewritten.every((cookie, index) => cookie === setCookies[index])) {
		return response;
	}

	const next = new Response(response.body, response);
	next.headers.delete('set-cookie');
	for (const cookie of rewritten) {
		next.headers.append('set-cookie', cookie);
	}
	return next;
}

export { createSupportId, setAuthenticatedLocals, clearAuthenticatedLocals };
