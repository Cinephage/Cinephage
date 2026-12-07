/**
 * Base-path helpers for serving Cinephage under a URL prefix
 * (e.g. `https://example.com/cinephage`).
 *
 * SvelteKit fixes `kit.paths.base` at build time, so the prefix comes from the
 * `BASE_PATH` environment variable when the app is built (Docker build arg of
 * the same name). An unset `BASE_PATH` builds for `/`, exactly as before.
 *
 * Every app-relative URL the code writes (links, `goto`, `fetch`, `redirect`,
 * `EventSource`, URLs handed to other apps) goes through `withBase()`. Server
 * code that routes on `event.url.pathname` strips the prefix first with
 * `stripBase()`. The `local/no-absolute-app-path` lint rule rejects new
 * root-relative literals in the places that need the prefix.
 *
 * This module has no SvelteKit imports, so it is safe in client code, server
 * code, workers and plain Node scripts alike.
 */

/**
 * Inlined by Vite's `define` (see vite.config.ts). Outside a Vite build (plain
 * Node scripts) the identifier is undeclared, hence the `typeof` guard.
 */
declare const __CINEPHAGE_BASE_PATH__: string | undefined;

/** A normalized base path: `''` at the root, else `/segment[/segment...]`. */
export type BasePath = '' | `/${string}`;

/**
 * Normalize a raw base path from configuration.
 *
 * Returns `''` for the root, otherwise a path with exactly one leading slash and
 * no trailing slash, as SvelteKit's `paths.base` requires. Throws on values that
 * cannot be a plain path prefix (query, fragment, scheme, dot segments, spaces).
 */
export function normalizeBasePath(raw: string | null | undefined): BasePath {
	const value = (raw ?? '').trim();
	if (value === '' || /^\/+$/.test(value)) return '';

	if (/[?#\s\\]/.test(value) || value.includes('://')) {
		throw new Error(
			`Invalid BASE_PATH "${value}": use a plain path prefix such as "/cinephage" (no scheme, query, fragment, spaces or backslashes).`
		);
	}

	const segments = value.split('/').filter(Boolean);
	if (segments.some((segment) => segment === '.' || segment === '..')) {
		throw new Error(`Invalid BASE_PATH "${value}": "." and ".." segments are not allowed.`);
	}

	return `/${segments.join('/')}`;
}

/**
 * Prefix an app-relative path (one starting with a single `/`) with `base`.
 *
 * Anything else (absolute URLs, protocol-relative `//host`, relative paths,
 * `#fragment`, `?query`, `data:`/`blob:` URLs) is returned unchanged, so the
 * helper can wrap values that are only sometimes app paths.
 *
 * The home page keeps its slash (`/` becomes `base + '/'`): that is the URL
 * SvelteKit serves the root route at under a base path, and `base` alone
 * answers with a redirect to it.
 */
export function joinBasePath(base: string, path: string): string {
	if (!base || !path.startsWith('/') || path.startsWith('//')) return path;
	return base + path;
}

/**
 * Remove `base` from the front of a request pathname so route checks can keep
 * comparing against root-relative paths (`/api/...`, `/login`).
 *
 * The prefix only matches on a segment boundary: with base `/cin`, the path
 * `/cinema` is left alone. A pathname outside the base is returned unchanged
 * (SvelteKit answers those with a 404 before any route runs).
 */
export function stripBasePath(base: string, pathname: string): string {
	if (!base) return pathname;
	if (pathname === base) return '/';
	if (pathname.startsWith(base + '/')) return pathname.slice(base.length);
	return pathname;
}

/** The base path this build was made for: `''` at the root, else e.g. `/cinephage`. */
export const BASE_PATH: BasePath = normalizeBasePath(
	typeof __CINEPHAGE_BASE_PATH__ === 'string' ? __CINEPHAGE_BASE_PATH__ : ''
);

/**
 * Prefix an app path with this build's base path. See {@link joinBasePath}.
 * `null` / `undefined` pass through, so optional image or link values can be
 * wrapped at the point they are rendered.
 */
export function withBase(path: string): string;
export function withBase<T extends null | undefined>(path: string | T): string | T;
export function withBase(path: string | null | undefined): string | null | undefined {
	return path ? joinBasePath(BASE_PATH, path) : path;
}

/** Strip this build's base path from a request pathname. See {@link stripBasePath}. */
export function stripBase(pathname: string): string {
	return stripBasePath(BASE_PATH, pathname);
}

/**
 * Append an app path to an absolute URL, keeping whatever path the URL already
 * carries — a proxy prefix, this build's BASE_PATH, an External URL's subpath —
 * so callers never have to know which of them is already present. The path's
 * own query and fragment replace the URL's.
 *
 * This is the only place an absolute URL is joined to an app path: the server's
 * `.strm`, streaming-session, Live TV, calendar-feed and OIDC URLs all come
 * through here.
 */
export function joinUrlPath(url: string, path: string): string {
	const parsed = new URL(url);
	const match = path.match(/^([^?#]*)(\?[^#]*)?(#.*)?$/);
	const pathname = match?.[1] ?? path;
	const prefix = parsed.pathname.replace(/\/+$/, '');
	parsed.pathname = `${prefix}/${pathname.replace(/^\/+/, '')}`;
	parsed.search = match?.[2] ?? '';
	parsed.hash = match?.[3] ?? '';
	return parsed.toString();
}

/**
 * Make sure an absolute base URL ends with `base`, appending it when missing.
 * Used for addresses the app advertises to other software (stream URLs, Live
 * TV exports, notification links) when they were derived from a bare origin.
 * A URL whose path already ends with `base` is returned unchanged (minus a
 * trailing slash), so a configured External URL that includes it is kept.
 */
export function ensureBasePathInUrl(base: string, url: string): string {
	const trimmed = url.replace(/\/+$/, '');
	if (!base) return trimmed;
	const parsed = URL.parse(trimmed);
	if (!parsed) return trimmed;
	const pathname = parsed.pathname.replace(/\/+$/, '');
	if (pathname === base || pathname.endsWith(base)) return trimmed;
	parsed.pathname = pathname + base;
	return parsed.toString().replace(/\/+$/, '');
}

/** {@link ensureBasePathInUrl} for this build's base path. */
export function ensureBaseInUrl(url: string): string {
	return ensureBasePathInUrl(BASE_PATH, url);
}
