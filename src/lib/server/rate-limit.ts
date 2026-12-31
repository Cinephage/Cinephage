import type { RequestEvent } from '@sveltejs/kit';

import { stripBase } from '#lib/paths.js';
interface RateLimitEntry {
	count: number;
	resetTime: number;
}

// In-memory store for rate limiting
// In production with multiple instances, use Redis
const rateLimitStore = new Map<string, RateLimitEntry>();

interface RateLimitConfig {
	windowMs: number; // Time window in milliseconds
	maxRequests: number; // Max requests per window
}

function hasAuthenticatedUserSession(event: RequestEvent): boolean {
	return Boolean(event.locals.user);
}

function isTokenApiKeyRoute(pathname: string): boolean {
	if (pathname.startsWith('/api/streaming/')) {
		return true;
	}
	if (pathname === '/api/livetv/playlist.m3u' || pathname.startsWith('/api/livetv/playlist.m3u/')) {
		return true;
	}
	if (pathname === '/api/livetv/epg.xml' || pathname.startsWith('/api/livetv/epg.xml/')) {
		return true;
	}
	if (pathname.startsWith('/api/livetv/stream/')) {
		return true;
	}
	// Calendar clients re-fetch every 15 minutes to a day; the poller must not
	// be throttled like UI traffic.
	if (pathname === '/api/calendar/feed.ics' || pathname.startsWith('/api/calendar/feed.ics/')) {
		return true;
	}

	return false;
}

function shouldEnforceApiRateLimit(event: RequestEvent): boolean {
	const pathname = stripBase(event.url.pathname);

	if (!pathname.startsWith('/api/')) {
		return false;
	}

	// Better Auth enforces its own database-backed limiter on /api/auth -
	// a second in-memory limit here would double-lock sign-in attempts.
	if (pathname.startsWith('/api/auth/')) {
		return false;
	}

	// Streaming/LiveTV playback routes already require a validated API key
	// and are governed by per-key limits in Better Auth.
	if (isTokenApiKeyRoute(pathname) && event.locals.apiKey) {
		return false;
	}

	// A signed player play token is the streaming credential for that request.
	// An HLS player pulls a master, a variant and a segment every few seconds,
	// which the shared per-IP ceiling would cut off mid-stream, exactly like
	// the streaming API key path above. The token and its live session are
	// re-verified in hooks on every request.
	if (isTokenApiKeyRoute(pathname) && event.locals.livePlayToken) {
		return false;
	}

	// Authenticated traffic is limited too. It used to be exempt so a shared
	// LAN IP would not throttle the UI, but that let any viewer hammer
	// viewer-allowed endpoints (and fan-out routes like /api/calendar) without
	// bound. Authenticated requests get a much higher ceiling instead.
	return true;
}

// Default rate limits
const DEFAULT_API_LIMIT: RateLimitConfig = {
	windowMs: 15 * 60 * 1000, // 15 minutes
	maxRequests: 100
};

const STREAMING_LIMIT: RateLimitConfig = {
	windowMs: 60 * 1000, // 1 minute
	maxRequests: 30
};

const ACTIVITY_API_LIMIT: RateLimitConfig = {
	windowMs: 15 * 60 * 1000, // 15 minutes
	maxRequests: 300
};

/**
 * Ceiling for signed-in UI traffic. High enough that page loads and polling
 * never hit it, low enough that a scripted loop is stopped: the audit found
 * authenticated requests were exempt entirely, so a viewer account could
 * hammer fan-out endpoints without bound.
 */
const AUTHENTICATED_API_LIMIT: RateLimitConfig = {
	windowMs: 15 * 60 * 1000, // 15 minutes
	maxRequests: 3000
};

const ACTIVITY_STREAM_LIMIT: RateLimitConfig = {
	windowMs: 15 * 60 * 1000, // 15 minutes
	maxRequests: 300
};

/**
 * Pictures shown to signed-in users. A library page asks for one per title, so
 * scrolling a large library takes thousands of them: counted with the rest,
 * they used up the general ceiling and blocked every other request.
 */
const AUTHENTICATED_IMAGE_LIMIT: RateLimitConfig = {
	windowMs: 15 * 60 * 1000, // 15 minutes
	maxRequests: 15000
};

/**
 * Live connections of signed-in users. Each tab opens one per page and retries
 * it every 30 seconds while the server is away, so there is room for many tabs.
 */
const AUTHENTICATED_EVENT_STREAM_LIMIT: RateLimitConfig = {
	windowMs: 15 * 60 * 1000, // 15 minutes
	maxRequests: 1000
};

const IMAGE_ROUTES = [
	/^\/api\/images\/tmdb\//,
	/^\/api\/logos\/file\//,
	/^\/api\/music\/albums\/[^/]+\/cover$/,
	/^\/api\/music\/artists\/[^/]+\/image$/,
	/^\/api\/music\/cover\//,
	/^\/api\/user\/avatar\/[^/]+$/
];

function isImageRequest(event: RequestEvent, pathname: string): boolean {
	return event.request.method === 'GET' && IMAGE_ROUTES.some((route) => route.test(pathname));
}

/**
 * EventSource always sends this header. A client that forges it only moves its
 * request to a lower ceiling.
 */
function isEventStreamRequest(event: RequestEvent): boolean {
	return (
		event.request.method === 'GET' &&
		(event.request.headers.get('accept')?.includes('text/event-stream') ?? false)
	);
}

/**
 * Per-session ceiling for signed live TV play-token traffic. HLS pulls a
 * manifest and a segment every few seconds, so the shared anonymous bucket is
 * wrong - but a token must not mean uncapped traffic either: a viewer who
 * mints a token cannot loop the stream route without bound.
 */
const LIVE_PLAY_TOKEN_LIMIT: RateLimitConfig = {
	windowMs: 60 * 1000, // 1 minute
	maxRequests: 240
};

/**
 * Check if an IP address is in a private/local network range
 * RFC1918 private ranges + loopback + link-local
 *
 * A missing address is not private: the caller must fail closed (do not trust
 * forwarded headers) rather than trust a header it cannot attribute.
 */
function isPrivateIp(ip: string | undefined | null): boolean {
	if (!ip) return false;

	// Handle IPv4-mapped IPv6 addresses
	if (ip.startsWith('::ffff:')) {
		ip = ip.slice(7);
	}

	// IPv4 ranges
	if (ip.includes('.')) {
		const parts = ip.split('.').map(Number);
		if (parts.length === 4 && parts.every((p) => !isNaN(p) && p >= 0 && p <= 255)) {
			// 10.0.0.0/8
			if (parts[0] === 10) return true;
			// 172.16.0.0/12
			if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
			// 192.168.0.0/16
			if (parts[0] === 192 && parts[1] === 168) return true;
			// 127.0.0.0/8 (loopback)
			if (parts[0] === 127) return true;
			// 169.254.0.0/16 (link-local/APIPA)
			if (parts[0] === 169 && parts[1] === 254) return true;
		}
	}

	// IPv6
	if (ip.includes(':')) {
		// ::1 (loopback)
		if (ip === '::1' || ip === '0:0:0:0:0:0:0:1') return true;
		// fc00::/7 (unique local)
		if (/^fc[0-9a-f]/i.test(ip)) return true;
		// fe80::/10 (link-local)
		if (/^fe80:/i.test(ip)) return true;
	}

	return false;
}

/**
 * Get rate limit key from request
 * Uses IP address + user agent hash for identification
 *
 * Security: Prevents IP spoofing by only trusting X-Forwarded-For when
 * the direct connection comes from a private IP (indicating a reverse proxy)
 */
export function getRateLimitKey(event: RequestEvent, prefix: string): string {
	// Signed-in traffic is keyed by account, not by address + user agent. The
	// user agent is client-controlled, so folding it into the key let a script
	// mint a fresh bucket per request; the account cannot be rotated without
	// signing in again (and sign-in is limited by Better Auth).
	const userId = event.locals.user?.id;
	if (userId) {
		return `${prefix}:user:${userId}`;
	}

	const forwardedFor = event.request.headers.get('x-forwarded-for');
	// The adapter resolves the peer address from the socket, which can be
	// absent for a connection it cannot attribute. Treat that as "unknown"
	// instead of throwing: an unhandled error here 500s the request before any
	// route handler or auth gate runs (support log: "Cannot read properties of
	// undefined (reading 'startsWith')" at isPrivateIp).
	const clientAddress: string | undefined = event.getClientAddress() || undefined;

	let ip: string | undefined;

	// Only trust X-Forwarded-For if the direct connection is from a private IP
	// (indicating we're behind a reverse proxy)
	if (forwardedFor && isPrivateIp(clientAddress)) {
		// Get the rightmost untrusted IP from the chain
		// This prevents clients from spoofing their IP by adding entries to the header
		const ips = forwardedFor.split(',').map((ip) => ip.trim());
		// Find the last IP that's NOT from a private range (the actual client)
		let clientIp: string | undefined = clientAddress;
		for (let i = ips.length - 1; i >= 0; i--) {
			if (!isPrivateIp(ips[i])) {
				clientIp = ips[i];
				break;
			}
		}
		ip = clientIp;
	} else {
		// Direct connection - use the actual client address
		ip = clientAddress;
	}

	// Anonymous traffic is keyed by address only. Rotating the user agent must
	// not buy a new bucket; a shared NAT still gets one budget, which is what
	// the anonymous ceiling (100 per 15 minutes) is sized for.
	return `${prefix}:${ip ?? 'unknown'}`;
}

/**
 * Check if request is within rate limit
 * Returns true if allowed, false if rate limited
 */
function isWithinLimit(key: string, config: RateLimitConfig, now = Date.now()): boolean {
	const entry = rateLimitStore.get(key);

	if (!entry || now > entry.resetTime) {
		// First request or window expired - create new entry
		rateLimitStore.set(key, {
			count: 1,
			resetTime: now + config.windowMs
		});
		return true;
	}

	if (entry.count >= config.maxRequests) {
		return false;
	}

	entry.count++;
	return true;
}

/**
 * Counts one hit against `key` in the shared store (pruned with the rest) and
 * returns whether it is within `maxRequests` per `windowMs`. For limits a
 * route applies itself, such as the password reset form; build the key with
 * getRateLimitKey() when it is per client.
 */
export function consumeRateLimit(
	key: string,
	windowMs: number,
	maxRequests: number,
	now = Date.now()
): boolean {
	return isWithinLimit(key, { windowMs, maxRequests }, now);
}

/**
 * Get remaining requests and reset time for headers
 */
function getRateLimitInfo(
	key: string,
	config: RateLimitConfig
): { remaining: number; resetTime: number } {
	const entry = rateLimitStore.get(key);

	if (!entry) {
		return { remaining: config.maxRequests - 1, resetTime: Date.now() + config.windowMs };
	}

	return {
		remaining: Math.max(0, config.maxRequests - entry.count),
		resetTime: entry.resetTime
	};
}

/**
 * The ceiling a request counts against, and the prefix of its bucket. Shared by
 * the check and the response headers, so that both speak of the same bucket.
 */
function getApiRateLimit(
	event: RequestEvent,
	pathname: string
): { config: RateLimitConfig; keyPrefix: string } {
	// Activity SSE is long-lived and should not compete with general API quota.
	if (pathname.startsWith('/api/activity/stream')) {
		return { config: ACTIVITY_STREAM_LIMIT, keyPrefix: 'activity-stream' };
	}
	if (pathname.startsWith('/api/activity')) {
		return { config: ACTIVITY_API_LIMIT, keyPrefix: 'activity' };
	}
	if (pathname.startsWith('/api/streaming/') || pathname.startsWith('/api/livetv/stream/')) {
		return { config: STREAMING_LIMIT, keyPrefix: 'stream' };
	}
	if (hasAuthenticatedUserSession(event)) {
		if (isImageRequest(event, pathname)) {
			return { config: AUTHENTICATED_IMAGE_LIMIT, keyPrefix: 'image-user' };
		}
		if (isEventStreamRequest(event)) {
			return { config: AUTHENTICATED_EVENT_STREAM_LIMIT, keyPrefix: 'event-stream-user' };
		}
		// Signed-in UI traffic still gets a ceiling, but high enough that a
		// normal browsing session never reaches it.
		return { config: AUTHENTICATED_API_LIMIT, keyPrefix: 'api-user' };
	}
	return { config: DEFAULT_API_LIMIT, keyPrefix: 'api' };
}

/**
 * Check rate limit for API requests
 * Returns null if allowed, or a Response if rate limited
 */
export function checkApiRateLimit(event: RequestEvent): Response | null {
	const pathname = stripBase(event.url.pathname);

	// Live TV play-token streams skip the shared per-IP bucket (an HLS client
	// would cut itself off mid-stream), but each playback session gets its own
	// bounded ceiling instead of being unlimited.
	if (event.locals.livePlayToken && isTokenApiKeyRoute(pathname)) {
		const sessionId = event.locals.livePlayTokenSessionId ?? 'unknown';
		const key = `live-play:${sessionId}`;
		if (!isWithinLimit(key, LIVE_PLAY_TOKEN_LIMIT)) {
			return rateLimitResponse(LIVE_PLAY_TOKEN_LIMIT, key);
		}
		return null;
	}

	if (!shouldEnforceApiRateLimit(event)) {
		return null;
	}

	// The streams that /api/live joins are part of one live connection of the
	// browser, which was counted when it came in.
	if (event.isSubRequest && isEventStreamRequest(event)) {
		return null;
	}

	const { config, keyPrefix } = getApiRateLimit(event, pathname);
	const key = getRateLimitKey(event, keyPrefix);

	if (!isWithinLimit(key, config)) {
		return rateLimitResponse(config, key);
	}

	return null;
}

function rateLimitResponse(config: RateLimitConfig, key: string): Response {
	const info = getRateLimitInfo(key, config);
	return new Response(
		JSON.stringify({
			success: false,
			error: 'Rate limit exceeded. Please try again later.',
			code: 'RATE_LIMITED'
		}),
		{
			status: 429,
			headers: {
				'Content-Type': 'application/json',
				'X-RateLimit-Limit': String(config.maxRequests),
				'X-RateLimit-Remaining': '0',
				'X-RateLimit-Reset': String(Math.ceil(info.resetTime / 1000)),
				'Retry-After': String(Math.ceil((info.resetTime - Date.now()) / 1000))
			}
		}
	);
}

/**
 * Middleware to apply rate limiting to API routes
 * Usage in hooks or individual routes
 */
export function applyRateLimitHeaders(event: RequestEvent, response: Response): Response {
	if (!shouldEnforceApiRateLimit(event)) {
		return response;
	}

	const pathname = stripBase(event.url.pathname);

	const { config, keyPrefix } = getApiRateLimit(event, pathname);
	const key = getRateLimitKey(event, keyPrefix);
	const info = getRateLimitInfo(key, config);

	// Clone response and add headers
	const newResponse = new Response(response.body, {
		status: response.status,
		statusText: response.statusText,
		headers: response.headers
	});

	newResponse.headers.set('X-RateLimit-Limit', String(config.maxRequests));
	newResponse.headers.set('X-RateLimit-Remaining', String(info.remaining));
	newResponse.headers.set('X-RateLimit-Reset', String(Math.ceil(info.resetTime / 1000)));

	return newResponse;
}

/**
 * Cleanup old rate limit entries periodically
 */
export function cleanupRateLimits(): void {
	const now = Date.now();
	for (const [key, entry] of rateLimitStore.entries()) {
		if (now > entry.resetTime) {
			rateLimitStore.delete(key);
		}
	}
}

// Run cleanup every 10 minutes without blocking process exit.
const cleanupInterval = setInterval(cleanupRateLimits, 10 * 60 * 1000);
if (cleanupInterval.unref) {
	cleanupInterval.unref();
}
