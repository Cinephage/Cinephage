/** SvelteKit request pipeline for localization, authentication, logging, and security. */

import { error, redirect } from '@sveltejs/kit';
import { sequence, type Handle } from '@sveltejs/kit/hooks';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { AUTH_BASE_PATH } from '#lib/auth/config.js';
import { createRequestLogger, runWithLogContext } from '#lib/logging/index.js';
import { isAppError } from '#lib/errors/index.js';
import { paraglideMiddleware } from '#lib/paraglide/server.js';
import { auth, isSetupComplete, repairCurrentUserAdminRole } from '#lib/server/auth/index.js';
import { isArrCompatPath, isCalledByArrCompat } from '#lib/server/arr/key-scope.js';
import { db } from '#lib/server/db/index.js';
import { user } from '#lib/server/db/schema.js';
import { checkApiRateLimit, applyRateLimitHeaders } from '#lib/server/rate-limit.js';
import { SECURITY_HEADERS, BASE_SECURITY_HEADERS } from '#lib/server/security/headers.js';
import {
	createSupportId,
	setAuthenticatedLocals,
	clearAuthenticatedLocals,
	applyCookieSecurity
} from '#lib/server/auth/session-helpers.js';
import { ensureServicesInitialized } from '#lib/server/services/initializer.js';
import { startAuthSessionPruner } from '#lib/server/auth/session-maintenance.js';
import { resolveDevice } from '#lib/server/devices/service.js';
import '#lib/server/services/shutdown.js';
import { handleError } from '#lib/server/hooks/error-handler.js';
import { originGuard } from '#lib/server/hooks/origin-guard.js';
import { shouldPreload } from '#lib/server/http/preload.js';
import { apiCompression } from '#lib/server/http/response-compression.js';
import { tunerAuthErrorHeaders, tunerStreamingKey } from '#lib/server/livetv/hdhomerun.js';
import {
	liveStreamLineupIdFromPath,
	verifyLivePlayToken
} from '#lib/server/livetv/player/play-token.js';
import { getPlaySessionService } from '#lib/server/livetv/player/PlaySessionService.js';

import { stripBase, withBase } from '#lib/paths.js';
import {
	asksForHiddenTitle,
	hiddenLibrariesFor,
	type Viewer
} from '#lib/server/library/visibility.js';
export { handleError };

const localeHandler: Handle = async ({ event, resolve }) => {
	return paraglideMiddleware(event.request, async ({ request, locale }) => {
		// event.request is readonly in SvelteKit 3; resolve against a copy
		// carrying paraglide's locale-aware request instead.
		return resolve(
			{ ...event, request },
			{
				transformPageChunk: ({ html }) => html.replace('%sveltekit.lang%', locale)
			}
		);
	});
};

/**
 * Normalize a URL pathname for route checks.
 *
 * SvelteKit matches routes on the decoded path, so `/%61pi/indexers` reaches
 * the same endpoint as `/api/indexers`. Comparing only the raw
 * `event.url.pathname` therefore let any signed-in viewer step around the
 * viewer gate by percent-encoding one character of the `/api` prefix: the gate
 * saw a non-API path while the router still matched the API route.
 *
 * `decodeURI` decodes the escapes the router treats as literal characters
 * while leaving reserved delimiters (`%2F`, `%3F`, `%23`) encoded, so the
 * encoded-slash fail-closed rule still sees them. Malformed escapes keep the
 * raw path, which cannot match a real route.
 */
function normalizeRoutePath(pathname: string): string {
	let decoded = pathname;
	try {
		decoded = decodeURI(pathname);
	} catch {
		// Malformed percent-escape: keep it raw; no route matches it.
	}
	return decoded.replace(/\/{2,}/g, '/').replace(/\/+$/, '') || '/';
}

const customHandler: Handle = async ({ event, resolve }) => {
	ensureServicesInitialized();
	startAuthSessionPruner();

	const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
	const clientId = event.request.headers.get('x-correlation-id');
	const correlationId = clientId && UUID_REGEX.test(clientId) ? clientId : randomUUID();
	const supportId = createSupportId();
	const requestLogger = createRequestLogger({
		requestId: correlationId,
		correlationId,
		supportId,
		logDomain: 'http',
		method: event.request.method,
		path: event.url.pathname
	});

	event.locals.correlationId = correlationId;
	event.locals.requestId = correlationId;
	event.locals.supportId = supportId;
	event.locals.logger = requestLogger;
	const pathname = event.url.pathname;
	// Route checks run on a normalized path: percent-escapes the router decodes
	// are decoded here too, duplicate slashes are collapsed and the trailing
	// slash is dropped, so "/%61pi/...", "//api/..." and "/api/x/" variants
	// cannot sidestep a prefix check. Raw pathname stays in the logs. The
	// BASE_PATH prefix (if the build has one) is stripped first so every
	// check below compares against root-relative app paths.
	const routePath = normalizeRoutePath(stripBase(pathname));

	return runWithLogContext(
		{
			requestId: correlationId,
			correlationId,
			supportId,
			logDomain: 'http',
			method: event.request.method,
			path: pathname
		},
		async () => {
			/** Movie/episode file and music track streams (the in-app players' routes). */
			function isLibraryStreamRoute(path: string): boolean {
				return (
					path.startsWith('/api/streaming/library/movie/') ||
					path.startsWith('/api/streaming/library/episode/') ||
					path.startsWith('/api/streaming/music/track/')
				);
			}

			/**
			 * Routes that use an API key instead of a session.
			 * The scope decides which key permission is required, so a streaming
			 * key cannot read a calendar feed and a calendar key cannot stream.
			 * Library movie/episode paths are also listed so keyed requests keep
			 * their streaming-key contract; cookie-only playback takes the
			 * session path via libraryStreamSessionAuth below.
			 */
			function tokenRouteScope(path: string): 'streaming' | 'calendar' | null {
				if (path === '/api/livetv/playlist.m3u' || path.startsWith('/api/livetv/playlist.m3u/')) {
					return 'streaming';
				}
				if (path === '/api/livetv/epg.xml' || path.startsWith('/api/livetv/epg.xml/')) {
					return 'streaming';
				}
				if (path.startsWith('/api/livetv/stream/')) {
					return 'streaming';
				}
				if (path.startsWith('/api/streaming/session/')) {
					return 'streaming';
				}
				if (path.startsWith('/api/streaming/usenet/')) {
					return 'streaming';
				}
				// Movie/episode files: keyed requests are token-only (verified in
				// the token branch); cookie-only GET/HEAD takes the session path
				// via libraryStreamSessionAuth.
				if (path.startsWith('/api/streaming/library/')) {
					return 'streaming';
				}
				// The track endpoint is what a music `.strm` names; media servers
				// fetch it with the streaming key in the query string.
				if (path.startsWith('/api/streaming/music/')) {
					return 'streaming';
				}
				// Per-account iCalendar feed, credentialed by a calendar-scoped key.
				if (path === '/api/calendar/feed.ics' || path.startsWith('/api/calendar/feed.ics/')) {
					return 'calendar';
				}
				return null;
			}

			const tunerMetadataRoute =
				event.route.id === '/(hdhomerun)/discover.json' ||
				event.route.id === '/(hdhomerun)/lineup_status.json';
			const tunerAuthorization = event.request.headers.get('authorization');
			const isTunerAuth =
				event.route.id === '/(hdhomerun)/lineup.json' ||
				(tunerMetadataRoute && tunerAuthorization !== null);
			const tokenApiScope = isTunerAuth ? 'streaming' : tokenRouteScope(routePath);
			// Library movie/episode/track streams are dual-auth: keyed requests
			// (x-api-key or ?api_key=) always stay on the token path below, and
			// keyless requests keep its API_KEY_REQUIRED answer. A cookie-bearing
			// GET/HEAD request takes normal session resolution so a signed-in
			// Cinephage account can direct-play. Key validation, scopes, and
			// banned-key-owner checks are unchanged.
			const requestMethod = event.request.method.toUpperCase();
			const hasCookieHeader = Boolean(event.request.headers.get('cookie'));
			const libraryStreamSessionAuth =
				isLibraryStreamRoute(routePath) &&
				(requestMethod === 'GET' || requestMethod === 'HEAD') &&
				hasCookieHeader &&
				!event.request.headers.get('x-api-key') &&
				!event.url.searchParams.get('api_key');
			const isTokenApiRoute = tokenApiScope !== null && !libraryStreamSessionAuth;

			function isHealthRoute(path: string): boolean {
				if (path === '/health' || path.startsWith('/health/')) {
					return true;
				}
				if (path === '/api/health' || path.startsWith('/api/health/')) {
					return true;
				}
				if (path === '/api/ready' || path.startsWith('/api/ready/')) {
					return true;
				}
				// Radarr/Sonarr's own /ping is unauthenticated.
				if (path === '/api/radarr/ping' || path === '/api/sonarr/ping') {
					return true;
				}
				return false;
			}

			/**
			 * Viewer (non-admin) API allowlist. Most routes carry no local role
			 * check, so this central gate is the enforcement layer: a viewer
			 * session may read the shared library/discover/calendar surfaces and
			 * manage its own devices, playback contexts and language; everything else under /api/
			 * is admin territory. GET-only by design - the write paths those
			 * pages offer (auto-search, subtitles, edits) are admin operations.
			 */
			function isViewerAllowedApiPath(path: string, method: string): boolean {
				// Live TV player surface: signed-in viewers may read the lineup and
				// guide and open/stop their own playback sessions. Every other
				// /api/livetv route stays admin-only.
				if (path === '/api/livetv/player/play' || path === '/api/livetv/player/stop') {
					return method === 'POST';
				}
				if (path === '/api/livetv/player' || path.startsWith('/api/livetv/player/')) {
					return method === 'GET' || method === 'HEAD';
				}
				// Direct playback of the local files behind library metadata the
				// viewer can already read (same read surface, now playable).
				if (isLibraryStreamRoute(path)) {
					return method === 'GET' || method === 'HEAD';
				}
				// Playback negotiation: viewers ask the server how to play a
				// library file they can already read (decision only, no job yet).
				if (path === '/api/playback/start') {
					return method === 'POST';
				}
				if (path === '/api/playback/capabilities') {
					return method === 'GET' || method === 'HEAD';
				}
				// Self-scoped watch state: a viewer reads and reports its own
				// playback position (the route keys every row by locals.user.id).
				if (path === '/api/playback/progress') {
					return method === 'GET' || method === 'HEAD' || method === 'POST' || method === 'DELETE';
				}
				// Self-scoped Continue Watching shelf (rows come from locals.user.id).
				if (path === '/api/playback/continue-watching') {
					return method === 'GET' || method === 'HEAD';
				}
				// Scrub previews: metadata and sprite sheets are read-only for
				// viewers; the generate task stays admin-only (POST falls through).
				if (path === '/api/playback/subtitles' || path.startsWith('/api/playback/subtitles/')) {
					return method === 'GET' || method === 'HEAD';
				}
				// A signed-in player fetches a sidecar subtitle as WebVTT and may
				// search/download subtitles for a title it can already play.
				if (path === '/api/subtitles/search' || path === '/api/subtitles/download') {
					return method === 'POST';
				}
				if (path === '/api/playback/trickplay') {
					return method === 'GET' || method === 'HEAD';
				}
				if (path.startsWith('/api/playback/trickplay/')) {
					return method === 'GET' || method === 'HEAD';
				}
				// Session playlist/segments/sidecars (GET) and the stop call (POST).
				// The session route enforces ownership against locals.user.id.
				if (path.startsWith('/api/playback/session/')) {
					return method === 'GET' || method === 'POST';
				}
				if (path === '/api/user/language') {
					return method === 'POST' || method === 'PUT';
				}
				// Self-scoped devices (own rows only, server-side).
				if (path === '/api/devices' || path.startsWith('/api/devices/')) {
					return true;
				}
				// Single SSE stream and the clock sync endpoint used by the player.
				if (path === '/api/stream') {
					return method === 'GET';
				}
				if (path === '/api/time') {
					return method === 'GET';
				}
				// Playback contexts: membership and self-scoped renderer checks live in
				// the routes, so a viewer can drive a playback of a title it can read.
				if (path === '/api/playbacks' || path.startsWith('/api/playbacks/')) {
					return true;
				}
				// Self-scoped media-server account linking (Quick Connect).
				if (path === '/api/user/media-server/link') {
					return method === 'GET' || method === 'POST' || method === 'PUT' || method === 'DELETE';
				}
				// Self-scoped Plex account linking (Plex PIN sign-in).
				if (path === '/api/user/media-server/plex-link') {
					return method === 'POST' || method === 'PUT';
				}
				// Self-scoped Emby account linking (username/password sign-in).
				if (path === '/api/user/media-server/emby-link') {
					return method === 'POST';
				}
				// Self-scoped per-account preferences (registry-validated keys).
				if (path === '/api/user/preferences' || path.startsWith('/api/user/preferences/')) {
					return method === 'GET' || method === 'PUT';
				}
				// Self-scoped Trakt and Plex watchlists (own rows only, server-side).
				if (path === '/api/user/watchlists') {
					return method === 'GET';
				}
				if (path === '/api/user/watchlists/link') {
					return method === 'POST' || method === 'PUT';
				}
				if (path.startsWith('/api/user/watchlists/')) {
					return method === 'PATCH' || method === 'DELETE' || method === 'POST';
				}
				// Own linked media-server avatar (image proxy, self only).
				if (path.startsWith('/api/user/media-server/avatar/')) {
					return method === 'GET';
				}
				// Self-uploaded avatar: upload/remove own (self-scoped server-side),
				// read any account's (renders in shared UI, same as the proxy above).
				if (path === '/api/user/avatar') {
					return method === 'POST' || method === 'DELETE';
				}
				if (path.startsWith('/api/user/avatar/')) {
					return method === 'GET';
				}
				// Media requests: creation + own-pending cancellation + reads.
				// Self-scope is enforced server-side in the routes; admin
				// mutations (approve/decline/retry/fulfill/bulk under
				// /api/requests/...) only allow GET/DELETE here, so their POSTs
				// fall through to the admin gate below.
				if (path === '/api/requests') {
					return method === 'GET' || method === 'POST';
				}
				if (path.startsWith('/api/requests/')) {
					return method === 'GET' || method === 'DELETE';
				}
				// Live updates of a tab over one connection. Every stream it joins
				// comes back through this gate with its own path.
				if (path === '/api/live') {
					return method === 'GET';
				}
				// Problem reports: file one, read and withdraw one's own (self-scoped
				// server-side). Closing is a PATCH and stays with the admin.
				if (path === '/api/problem-reports') {
					return method === 'GET' || method === 'POST';
				}
				if (path.startsWith('/api/problem-reports/')) {
					return method === 'DELETE';
				}
				// Own in-app notification feed (GET), clearing it (DELETE) and
				// mark-read (POST on /read).
				if (path === '/api/user/notifications') {
					return method === 'GET' || method === 'DELETE';
				}
				if (path === '/api/user/notifications/read') {
					return method === 'POST';
				}
				// Own notification connections (self-scoped server-side).
				if (path === '/api/user/notifications/test') {
					return method === 'POST';
				}
				if (
					path === '/api/user/notifications/connections' ||
					path.startsWith('/api/user/notifications/connections/')
				) {
					return ['GET', 'POST', 'PATCH', 'DELETE'].includes(method);
				}
				// Client crash reports are public (they fire from /login before a
				// session exists) and same-origin gated in the endpoint itself, so
				// a signed-in viewer must be able to file one too.
				if (path === '/api/settings/logs/client-report') {
					return method === 'POST';
				}
				// Own calendar-feed subscription: read the URL, change its options.
				// Rows are hard-scoped to locals.user.id in the route.
				if (path === '/api/calendar/subscription') {
					return method === 'GET' || method === 'PUT';
				}
				// Music listening layer (viewer-readable): home shelves, recents,
				// self-scoped progress, queue seeds, radio and lyrics. Playlists are
				// server-owned and self-scoped in the routes, so a viewer may edit
				// their own lists.
				if (
					path === '/api/music/home' ||
					path === '/api/music/recents' ||
					path === '/api/music/queue' ||
					path === '/api/music/radio'
				) {
					return method === 'GET' || method === 'HEAD';
				}
				// A viewer's own music smart list: its items (read and add /
				// exclude / include) and refresh. Each route checks the list
				// belongs to the viewer; all other smart list routes stay admin.
				if (/^\/api\/smartlists\/[^/]+\/items$/.test(path)) {
					return ['GET', 'HEAD', 'POST'].includes(method);
				}
				if (/^\/api\/smartlists\/[^/]+\/refresh$/.test(path)) {
					return method === 'POST';
				}
				// The owner tunes their own listening list; the route restricts
				// which fields a non-admin may change and checks ownership.
				if (/^\/api\/smartlists\/[^/]+$/.test(path)) {
					return method === 'PUT';
				}
				if (path === '/api/music/progress') {
					return method === 'GET' || method === 'HEAD' || method === 'POST' || method === 'DELETE';
				}
				// A viewer's own likes: one heart on a track (later a movie or a
				// series). Every row is keyed by locals.user.id in the route.
				if (path === '/api/likes') {
					return (
						method === 'GET' || method === 'HEAD' || method === 'POST' || method === 'DELETE'
					);
				}
				if (path === '/api/music/playlists' || path.startsWith('/api/music/playlists/')) {
					return ['GET', 'HEAD', 'POST', 'PATCH', 'DELETE'].includes(method);
				}
				if (/^\/api\/music\/tracks\/[^/]+\/lyrics$/.test(path)) {
					return method === 'GET' || method === 'HEAD';
				}
				if (method !== 'GET' && method !== 'HEAD') {
					return false;
				}
				if (path === '/api/discover' || path.startsWith('/api/discover/')) {
					return true;
				}
				if (path === '/api/tmdb' || path.startsWith('/api/tmdb/')) {
					return true;
				}
				// Posters, backdrops and portraits on the library, discover and
				// search pages load from the local TMDB image cache.
				if (path.startsWith('/api/images/tmdb/')) {
					return true;
				}
				if (path === '/api/calendar' || path.startsWith('/api/calendar/')) {
					return true;
				}
				if (path === '/api/library/movies' || path.startsWith('/api/library/movies/')) {
					return true;
				}
				if (path === '/api/library/series' || path.startsWith('/api/library/series/')) {
					return true;
				}
				// Title lookup behind the global search palette (read-only).
				if (path === '/api/library/search') {
					return true;
				}
				// Global language/region/original-language settings power the
				// viewer's Discover filters; the singleton holds no secrets and
				// writes stay admin-only (PUT is not a GET/HEAD).
				if (path === '/api/subtitles/language-settings') {
					return true;
				}
				// The music pages follow the movies/TV model: viewers browse, writes
				// stay admin. Only the read surfaces are allowlisted; job control and
				// imports remain admin territory.
				if (
					path === '/api/music/albums' ||
					path.startsWith('/api/music/albums/') ||
					path === '/api/music/artists' ||
					path.startsWith('/api/music/artists/') ||
					path === '/api/music/search' ||
					path === '/api/music/tracks' ||
					path === '/api/music/settings' ||
					// A count only, for the downloading badge.
					path === '/api/music/downloads' ||
					path === '/api/music/scan-issues'
				) {
					return true;
				}
				// Album and artist art on the music pages loads from the local
				// cover-art cache, like the TMDB images above.
				if (path.startsWith('/api/music/cover/')) {
					return true;
				}
				if (path === '/api/system/status') {
					return true;
				}
				return false;
			}

			// /api/auth is served by the catch-all route (api/auth/[[...all]]).
			// Auth requests flow through to the shared response tail - security
			// headers, correlation IDs, logging - but skip session resolution,
			// setup/login redirects, and rate limiting here: Better Auth owns its
			// own origin checks and database-backed rate limiter for those paths.
			const isAuthRoute =
				routePath === AUTH_BASE_PATH || routePath.startsWith(`${AUTH_BASE_PATH}/`);

			/**
			 * Streaming-scoped keys must never authenticate the Better Auth
			 * surface. The api-key plugin is configured with
			 * enableSessionForAPIKeys, and its before-hook bridges ANY valid key
			 * into the owner's session without inspecting permissions - so a
			 * playback key (routinely embedded in .strm files, .m3u playlists and
			 * proxy logs) could reach list-sessions, update-user and
			 * api-key/create. The main gate below already refuses to bridge such
			 * keys; /api/auth bypasses the main gate entirely, so refuse them here.
			 */
			const rejectStreamingKeyOnAuthRoute = async (): Promise<Response | null> => {
				if (!isAuthRoute) return null;
				const presented = event.request.headers.get('x-api-key');
				if (!presented) return null;

				const fullAccess = await auth.api
					.verifyApiKey({
						body: { key: presented, permissions: { default: ['*'] } }
					})
					.then((verify) => verify.valid)
					.catch(() => false);
				if (fullAccess) return null;

				requestLogger.warn(
					{ logDomain: 'auth', endpoint: pathname },
					'[Auth] Rejected non-full-access API key on the auth surface'
				);
				return Response.json(
					{
						success: false,
						error: 'Unauthorized',
						code: 'UNAUTHORIZED'
					},
					{
						status: 401,
						headers: {
							'x-correlation-id': correlationId,
							'x-support-id': supportId,
							...BASE_SECURITY_HEADERS
						}
					}
				);
			};

			/**
			 * Session resolution, API-key gates, setup/login redirects, rate
			 * limiting, and legacy URL redirects for everything EXCEPT /api/auth.
			 * Returns a Response when the request must not reach the endpoint,
			 * null to continue to the shared response tail.
			 */
			const applyRequestGates = async (): Promise<Response | null> => {
				let session = null;
				let apiKey = null;

				if (!isTokenApiRoute) {
					// Real Radarr/Sonarr accept the API key as either the X-Api-Key
					// header or an `apikey` query parameter (see the real openapi.json
					// securitySchemes) - arr clients like Jellyseerr/Overseerr (Seerr) use the
					// query parameter for their Radarr/Sonarr connections, so the
					// arr-compat routes need it accepted there too, not just the header.
					// Query-param credentials anywhere else would leak into proxy access
					// logs, browser history, and Referer headers, so they stay
					// arr-compat-only; the header works on every route.
					const isArrCompatRoute = isArrCompatPath(routePath);
					const apiKeyHeader =
						event.request.headers.get('x-api-key') ||
						(isArrCompatRoute
							? event.url.searchParams.get('apikey') || event.url.searchParams.get('api_key')
							: null);
					if (apiKeyHeader) {
						// Only full-access (main) keys may bridge to an owner session
						// on every route. Streaming-scoped keys are playback-only credentials
						// designed to live in .m3u/.strm URLs where proxies and media
						// servers routinely log them - they must never authenticate the
						// general API surface, not even for their owner.
						// The permissions of a key are read here and not asked for: Better Auth
						// logs an error for each permission that a valid key lacks.
						const held = await auth.api
							.verifyApiKey({ body: { key: apiKeyHeader } })
							.then((verify) => (verify.valid ? verify.key?.permissions : null))
							.catch(() => null);
						// The key of the Radarr/Sonarr layer opens that layer, and the
						// routes the layer itself calls with the key it was given.
						// A client cannot make its own request pass for such a call.
						const inArrScope =
							isArrCompatRoute || (event.isSubRequest && isCalledByArrCompat(routePath));
						if (held?.default?.includes('*') || (inArrScope && held?.arr?.includes('*'))) {
							try {
								session = await auth.api.getSession({
									headers: new Headers({ 'x-api-key': apiKeyHeader })
								});
								apiKey = apiKeyHeader;
							} catch {
								// Invalid API key, continue to cookie auth
							}
						}
					}

					if (!session) {
						try {
							// Cookie-session resolution only. The raw request
							// headers still carry x-api-key, and the api-key
							// plugin's enableSessionForAPIKeys before-hook would
							// bridge ANY valid key - streaming-scoped included -
							// into a full owner session here, bypassing the
							// full-access gate above.
							const cookieOnlyHeaders = new Headers(event.request.headers);
							cookieOnlyHeaders.delete('x-api-key');
							session = await auth.api.getSession({
								headers: cookieOnlyHeaders
							});
						} catch {
							// getSession throws (instead of returning null) when the request
							// carries an invalid x-api-key header - treat it as anonymous so the
							// request 401s instead of erroring.
						}
					}

					if (session) {
						// Bootstrap repair: a non-admin session is promoted only
						// while exactly one account exists; with multiple
						// accounts a user-role session passes through un-promoted.
						if (
							session.user?.id &&
							session.user.role !== 'admin' &&
							(await repairCurrentUserAdminRole(session.user.id))
						) {
							session = { ...session, user: { ...session.user, role: 'admin' } };
						}

						setAuthenticatedLocals(event, session, apiKey);
						try {
							event.locals.device = await resolveDevice(event);
						} catch {
							event.locals.device = null;
						}
					} else {
						clearAuthenticatedLocals(event);
					}
				} else {
					clearAuthenticatedLocals(event);
				}

				const setupComplete = await isSetupComplete();

				function isPublicRoute(path: string): boolean {
					// Some tuner clients only send Basic auth when fetching the lineup.
					if (tunerMetadataRoute) {
						return true;
					}
					if (path === '/login' || path.startsWith('/login/')) {
						return true;
					}
					if (isHealthRoute(path)) {
						return true;
					}
					// Client error reports must be receivable pre-auth - crashes on
					// /login happen before a session exists. The endpoint itself
					// enforces same-origin + payload validation.
					if (path === '/api/settings/logs/client-report') {
						return true;
					}
					// A Jellyfin server fetches its plugin repository server-to-server,
					// so it has no Cinephage session. These routes expose only the
					// bundled plugin's metadata and package.
					if (
						path === '/api/jellyfin-plugin/manifest.json' ||
						path.startsWith('/api/jellyfin-plugin/packages/')
					) {
						return true;
					}
					return false;
				}

				/** Who a keyed request acts for; it has no session. */
				let keyOwner: Viewer | null = null;

				if (isTokenApiRoute) {
					// A signed player play token is self-contained for its own stream
					// route: no API key and no session required. Anything else on a
					// token route still needs the streaming API key below.
					const livePlayToken = routePath.startsWith('/api/livetv/stream/')
						? event.url.searchParams.get('token')
						: null;
					if (livePlayToken) {
						const verdict = verifyLivePlayToken(livePlayToken);
						const requestedLineupId = liveStreamLineupIdFromPath(routePath);
						const session = verdict.valid
							? getPlaySessionService().get(verdict.payload.sessionId)
							: null;
						const owner = verdict.valid
							? db
									.select({ banned: user.banned })
									.from(user)
									.where(eq(user.id, verdict.payload.userId))
									.get()
							: undefined;
						const authorised =
							verdict.valid &&
							requestedLineupId === verdict.payload.lineupItemId &&
							session !== null &&
							session.userId === verdict.payload.userId &&
							session.lineupItemId === verdict.payload.lineupItemId &&
							owner !== undefined &&
							!owner.banned;
						if (!authorised) {
							requestLogger.warn(
								{
									logDomain: 'auth',
									endpoint: pathname,
									reason: verdict.valid ? 'session' : verdict.reason
								},
								'[Auth] Rejected live TV play token'
							);
							return Response.json(
								{
									success: false,
									error: 'Invalid or expired play token',
									code: 'INVALID_PLAY_TOKEN'
								},
								{
									status: 401,
									headers: {
										'x-correlation-id': correlationId,
										'x-support-id': supportId,
										...BASE_SECURITY_HEADERS
									}
								}
							);
						}
						event.locals.livePlayToken = true;
						event.locals.livePlayTokenSessionId = session?.id;
					}
					if (!livePlayToken) {
						const apiKey = isTunerAuth
							? tunerStreamingKey(tunerAuthorization)
							: event.url.searchParams.get('api_key') || event.request.headers.get('x-api-key');
						const tokenErrorHeaders = {
							'x-correlation-id': correlationId,
							'x-support-id': supportId,
							...BASE_SECURITY_HEADERS,
							...(isTunerAuth && tunerAuthErrorHeaders)
						};

						if (!apiKey) {
							return Response.json(
								{
									success: false,
									error: 'API key required',
									code: 'API_KEY_REQUIRED'
								},
								{
									status: 401,
									headers: tokenErrorHeaders
								}
							);
						}

						try {
							const scope: Record<string, string[]> =
								tokenApiScope === 'calendar' ? { calendar: ['read'] } : { streaming: ['*'] };
							let verifyResult = await auth.api.verifyApiKey({
								body: { key: apiKey, permissions: scope }
							});

							// Preserve main-key support for existing feeds. Tuner lineups only
							// embed streaming credentials in playable URLs.
							if (!verifyResult.valid && !isTunerAuth) {
								verifyResult = await auth.api.verifyApiKey({
									body: {
										key: apiKey,
										permissions: {
											default: ['*']
										}
									}
								});
							}

							if (
								!verifyResult.valid ||
								(isTunerAuth && verifyResult.key?.permissions?.default?.includes('*'))
							) {
								requestLogger.warn(
									{
										logDomain: 'auth',
										endpoint: pathname,
										error: verifyResult.error?.message || 'Invalid permissions'
									},
									'[Auth] API key does not hold the permission this route requires'
								);

								return Response.json(
									{
										success: false,
										error: 'Unauthorized',
										code: 'UNAUTHORIZED'
									},
									{
										status: 401,
										headers: tokenErrorHeaders
									}
								);
							}

							// Bans must reach streaming too: verifyApiKey only inspects
							// the key row, so a banned owner's key would otherwise keep
							// playing until the key-disable side of the ban flow lands.
							// (user.update.after in auth.ts is the durable side of this.)
							const keyOwnerId =
								typeof verifyResult.key?.referenceId === 'string'
									? verifyResult.key.referenceId
									: null;
							if (keyOwnerId) {
								const owner = db
									.select({ id: user.id, role: user.role, banned: user.banned })
									.from(user)
									.where(eq(user.id, keyOwnerId))
									.get();
								keyOwner = owner ?? null;
								if (owner?.banned) {
									requestLogger.warn(
										{ logDomain: 'auth', endpoint: pathname },
										'[Auth] Rejected streaming key for banned owner'
									);
									return Response.json(
										{
											success: false,
											error: 'Unauthorized',
											code: 'UNAUTHORIZED'
										},
										{
											status: 401,
											headers: tokenErrorHeaders
										}
									);
								}
							}

							event.locals.apiKey = apiKey;
							event.locals.apiKeyPermissions = verifyResult.key?.permissions || null;
							event.locals.apiKeyId = verifyResult.key?.id ?? null;
							event.locals.apiKeyOwnerId = keyOwnerId;
						} catch (error) {
							requestLogger.error(
								{
									err: error,
									logDomain: 'auth',
									endpoint: pathname
								},
								'[Auth] API key validation error'
							);

							return Response.json(
								{
									success: false,
									error: 'API key validation failed',
									code: 'INVALID_API_KEY'
								},
								{
									status: 401,
									headers: tokenErrorHeaders
								}
							);
						}
					}
				} else {
					if (!setupComplete) {
						if (isHealthRoute(routePath)) {
							return resolve(event);
						}
						if (!routePath.startsWith('/setup')) {
							throw redirect(302, withBase('/setup'));
						}
					} else {
						if (!event.locals.user && !isPublicRoute(routePath)) {
							if (routePath.startsWith('/api/')) {
								return Response.json(
									{
										success: false,
										error: 'Unauthorized',
										code: 'UNAUTHORIZED'
									},
									{
										status: 401,
										headers: {
											'x-correlation-id': correlationId,
											'x-support-id': supportId,
											...SECURITY_HEADERS
										}
									}
								);
							}

							throw redirect(302, withBase('/login'));
						}
					}
				}

				/**
				 * Admin-only page sections. A layout load is not an authorization
				 * boundary in SvelteKit: a client can request a leaf's __data.json
				 * with ?x-sveltekit-invalidated=<mask>, which marks the layout nodes
				 * "skip" and never runs their load. The check therefore has to live
				 * here, where no query parameter can bypass it.
				 */
				function isAdminOnlyPageSection(path: string): boolean {
					return (
						path === '/settings' ||
						path.startsWith('/settings/') ||
						path === '/setup/assistant' ||
						path.startsWith('/setup/assistant/') ||
						path === '/livetv' ||
						path.startsWith('/livetv/')
					);
				}

				if (
					event.locals.user &&
					isAdminOnlyPageSection(routePath) &&
					(event.locals.user.role !== 'admin' || event.locals.user.banned)
				) {
					throw error(403, 'Admin access required');
				}

				// A banned account fails closed everywhere, not just on admin pages.
				// Banning deletes sessions, so this only catches a stale cookie or a
				// replay - but the previous viewer gate treated a banned viewer as a
				// viewer and let it keep every allowlisted read.
				if (event.locals.user?.banned) {
					if (routePath.startsWith('/api/')) {
						return Response.json(
							{
								success: false,
								error: 'Account is banned',
								code: 'FORBIDDEN'
							},
							{
								status: 403,
								headers: {
									'x-correlation-id': correlationId,
									'x-support-id': supportId,
									...SECURITY_HEADERS
								}
							}
						);
					}
					throw error(403, 'Account is banned');
				}

				// Viewer API gate: once authenticated, non-admin sessions are
				// confined to the read-only surfaces. Token-only streaming routes
				// never resolve a session here (locals.user stays null), so they
				// are unaffected; admins, admin-owned API keys, and viewers
				// allowlisted for library file streams pass through.
				// A banned flag also fails closed for every role - banning
				// deletes sessions, so this only catches races and replays.
				// Percent-encoded slashes fail closed: no allowlisted prefix
				// legitimately contains %2f, and a router that decoded one into
				// a separator would turn "/api/library/movies%2f..%2f" into an
				// arbitrary path.
				if (
					routePath.startsWith('/api/') &&
					event.locals.user &&
					(event.locals.user.role !== 'admin' || event.locals.user.banned)
				) {
					const method = event.request.method.toUpperCase();
					const hasEncodedSlash = /%2f/i.test(routePath);
					if (hasEncodedSlash || !isViewerAllowedApiPath(routePath, method)) {
						return Response.json(
							{
								success: false,
								error: 'Forbidden. Admin access required.',
								code: 'FORBIDDEN'
							},
							{
								status: 403,
								headers: {
									'x-correlation-id': correlationId,
									'x-support-id': supportId,
									...SECURITY_HEADERS
								}
							}
						);
					}
				}

				// A title in a library hidden from this account is answered like one
				// that does not exist, on its page and on every route below its id.
				if (
					asksForHiddenTitle(
						event.route.id,
						event.params,
						hiddenLibrariesFor(event.locals.user ?? keyOwner)
					)
				) {
					if (!routePath.startsWith('/api/')) throw error(404, 'Not found');
					return Response.json(
						{ success: false, error: 'Not found', code: 'NOT_FOUND' },
						{
							status: 404,
							headers: {
								'x-correlation-id': correlationId,
								'x-support-id': supportId,
								...SECURITY_HEADERS
							}
						}
					);
				}

				if (routePath.startsWith('/api/')) {
					const rateLimitResponse = checkApiRateLimit(event);
					if (rateLimitResponse) {
						return rateLimitResponse;
					}
				}

				if (setupComplete && event.locals.user) {
					if (routePath === '/setup' || routePath === '/login' || routePath.startsWith('/login/')) {
						throw redirect(302, withBase('/'));
					}
				}

				if (routePath === '/movies' || routePath === '/library/movie') {
					throw redirect(308, withBase('/library/movies'));
				}
				if (routePath === '/tv') {
					throw redirect(308, withBase('/library/tv'));
				}
				if (
					routePath === '/movie' ||
					routePath === '/discover/movie' ||
					routePath === '/discover/tv' ||
					routePath === '/discover/person' ||
					routePath === '/person'
				) {
					throw redirect(308, withBase('/discover'));
				}
				if (routePath.startsWith('/movie/')) {
					throw redirect(308, withBase(`/discover/movie/${routePath.slice('/movie/'.length)}`));
				}
				if (routePath.startsWith('/tv/')) {
					throw redirect(308, withBase(`/discover/tv/${routePath.slice('/tv/'.length)}`));
				}
				if (routePath.startsWith('/person/')) {
					throw redirect(308, withBase(`/discover/person/${routePath.slice('/person/'.length)}`));
				}

				return null;
			};

			if (!isAuthRoute) {
				const gateResponse = await applyRequestGates();
				if (gateResponse) {
					return gateResponse;
				}
			} else {
				const authKeyResponse = await rejectStreamingKeyOnAuthRoute();
				if (authKeyResponse) {
					return authKeyResponse;
				}
			}

			const isStreamingRoute = routePath.startsWith('/api/streaming/');

			requestLogger.debug('Incoming request');

			const startTime = performance.now();

			try {
				const response = await resolve(event, {
					preload: shouldPreload
				});

				response.headers.set('x-correlation-id', correlationId);

				if (pathname.startsWith('/api/')) {
					const responseWithRateLimit = applyRateLimitHeaders(event, response);
					responseWithRateLimit.headers.forEach((value, key) => {
						if (key.startsWith('x-ratelimit')) {
							response.headers.set(key, value);
						}
					});
				}

				if (isStreamingRoute) {
					for (const [header, value] of Object.entries(BASE_SECURITY_HEADERS)) {
						response.headers.set(header, value);
					}
					// Proxied media can answer text/html (a provider error page).
					// These routes deliberately skip the page CSP, so give every
					// streaming response a sandbox so such a document cannot run
					// script on the app origin.
					response.headers.set('Content-Security-Policy', "default-src 'none'; sandbox");
					response.headers.set('Access-Control-Allow-Origin', '*');
					response.headers.set('Access-Control-Allow-Methods', 'GET, OPTIONS');
					response.headers.set('Access-Control-Allow-Headers', 'Range, Content-Type');
				} else {
					for (const [header, value] of Object.entries(SECURITY_HEADERS)) {
						// SvelteKit's per-page CSP carries the hashes for its inline
						// bootstrap (kit.csp hash mode); overwriting it with the static
						// fallback would block client-side JS. API responses never get a
						// page CSP, so they keep the static header.
						if (header === 'Content-Security-Policy' && response.headers.has(header)) {
							continue;
						}
						response.headers.set(header, value);
					}
				}

				const duration = Math.round(performance.now() - startTime);
				requestLogger.debug({ status: response.status, durationMs: duration }, 'Request completed');

				// One cookie rule for every response: constant cookie names, and the
				// `Secure` attribute decided from this request alone - see
				// applyCookieSecurity's doc comment in
				// `src/lib/server/auth/session-helpers.ts` (#615, #720).
				return applyCookieSecurity(event, response);
			} catch (error) {
				if (isStreamingRoute) {
					requestLogger.error({ err: error, logDomain: 'streams' }, 'Streaming route error');
					const message = error instanceof Error ? error.message : 'Stream error';
					return new Response(message, {
						status: 500,
						headers: {
							'Content-Type': 'text/plain',
							'x-correlation-id': correlationId,
							'x-support-id': supportId,
							...BASE_SECURITY_HEADERS
						}
					});
				}

				requestLogger.error({ err: error }, 'Unhandled error in request');

				if (isAppError(error)) {
					const response = Response.json(
						{
							success: false,
							...error.toJSON()
						},
						{
							status: error.statusCode,
							headers: {
								'x-correlation-id': correlationId,
								'x-support-id': supportId,
								...SECURITY_HEADERS
							}
						}
					);
					return response;
				}

				const response = Response.json(
					{
						success: false,
						error: 'Internal Server Error',
						code: 'INTERNAL_ERROR'
					},
					{
						status: 500,
						headers: {
							'x-correlation-id': correlationId,
							'x-support-id': supportId,
							...SECURITY_HEADERS
						}
					}
				);
				return response;
			}
		}
	);
};

export const handle = sequence(originGuard, localeHandler, apiCompression, customHandler);
