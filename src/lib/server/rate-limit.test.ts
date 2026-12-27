import type { RequestEvent } from '@sveltejs/kit';
import { describe, expect, it } from 'vitest';

import { applyRateLimitHeaders, checkApiRateLimit } from './rate-limit.js';

function createEvent(
	pathname: string,
	options: {
		authenticatedUser?: boolean;
		apiKey?: boolean;
		livePlayToken?: boolean;
		livePlayTokenSessionId?: string;
		userAgent?: string;
		/** Simulates a peer the adapter cannot attribute (no socket address). */
		unattributable?: boolean;
		/** A forwarded peer header as a reverse proxy would send it. */
		forwardedFor?: string;
		/** Each account has its own buckets: a test that fills one takes its own. */
		userId?: string;
		accept?: string;
		method?: string;
		/** A request the server makes to itself through `event.fetch`. */
		isSubRequest?: boolean;
	} = {}
): RequestEvent {
	const headers: Record<string, string> = {
		'user-agent': options.userAgent ?? 'vitest-agent'
	};
	if (options.forwardedFor) headers['x-forwarded-for'] = options.forwardedFor;
	if (options.accept) headers.accept = options.accept;
	const request = new Request(`http://localhost${pathname}`, { headers, method: options.method });

	return {
		request,
		isSubRequest: options.isSubRequest ?? false,
		url: new URL(request.url),
		locals: {
			correlationId: 'test-correlation-id',
			user: options.authenticatedUser
				? ({
						id: options.userId ?? 'test-user',
						name: 'Test Admin',
						email: 'admin@example.com',
						emailVerified: false,
						image: null,
						username: 'admin',
						displayUsername: 'admin',
						role: 'admin',
						language: 'en',
						banned: false,
						banReason: null,
						banExpires: null,
						createdAt: new Date(),
						updatedAt: new Date()
					} as App.Locals['user'])
				: null,
			session: null,
			apiKey: options.apiKey ? 'test-api-key' : null,
			livePlayToken: options.livePlayToken,
			livePlayTokenSessionId: options.livePlayToken
				? (options.livePlayTokenSessionId ?? 'live-session-default')
				: undefined,
			apiKeyPermissions: null
		},
		getClientAddress: () =>
			options.unattributable ? (undefined as unknown as string) : '127.0.0.1'
	} as unknown as RequestEvent;
}

describe('checkApiRateLimit', () => {
	it('does not throw when the peer address cannot be resolved', () => {
		// adapter-node has no socket peer for some transports; getClientAddress()
		// then returns undefined. Reading .startsWith on it used to throw out of
		// the request gate, so every such request answered 500 before routing.
		const userAgent = `unattributable-${Date.now()}`;

		// The forwarded header is what makes the missing address reach
		// isPrivateIp() - a proxy in front of the app always sends it.
		expect(() =>
			checkApiRateLimit(
				createEvent('/api/system/status', {
					unattributable: true,
					userAgent,
					forwardedFor: '203.0.113.7'
				})
			)
		).not.toThrow();
	});

	it('does not throttle normal authenticated browsing', () => {
		// A page load plus its parallel API calls is well under a hundred
		// requests; the limit must never bite during ordinary use.
		const userAgent = `auth-browse-${Date.now()}`;
		for (let i = 0; i < 100; i++) {
			const response = checkApiRateLimit(
				createEvent('/api/library/series', {
					authenticatedUser: true,
					userAgent
				})
			);
			expect(response).toBeNull();
		}
	});

	it('still caps authenticated API traffic, at a higher ceiling', () => {
		// Authenticated requests used to be exempt entirely, so any viewer could
		// loop a fan-out endpoint without bound. They now get their own bucket:
		// normal UI use stays far below it, a scripted loop does not.
		const userAgent = `auth-loop-${Date.now()}`;
		let blockedResponse: Response | null = null;

		for (let i = 0; i < 3001; i++) {
			blockedResponse = checkApiRateLimit(
				createEvent('/api/library/movies', {
					authenticatedUser: true,
					userAgent
				})
			);
			if (blockedResponse) break;
		}

		expect(blockedResponse).not.toBeNull();
		expect(blockedResponse?.status).toBe(429);
	});

	it('continues to rate limit unauthenticated API requests', () => {
		const userAgent = `unauth-user-${Date.now()}`;
		let blockedResponse: Response | null = null;

		for (let i = 0; i < 101; i++) {
			blockedResponse = checkApiRateLimit(createEvent('/api/library/movies', { userAgent }));
		}

		expect(blockedResponse).not.toBeNull();
		expect(blockedResponse?.status).toBe(429);
	});

	it('never applies the shared in-memory limiter to auth endpoints (Better Auth owns them)', () => {
		const userAgent = `auth-route-${Date.now()}`;
		for (let i = 0; i < 50; i++) {
			const response = checkApiRateLimit(
				createEvent('/api/auth/sign-in/email', {
					authenticatedUser: false,
					userAgent
				})
			);
			expect(response).toBeNull();
		}
	});

	it('caps play-token live TV stream traffic per playback session', () => {
		const userAgent = `live-play-token-cap-${Date.now()}`;
		const sessionId = `live-session-${Date.now()}`;
		let blocked: Response | null = null;
		for (let i = 0; i < 241; i++) {
			blocked = checkApiRateLimit(
				createEvent('/api/livetv/stream/lineup-1/segment.ts', {
					livePlayToken: true,
					livePlayTokenSessionId: sessionId,
					userAgent
				})
			);
			if (blocked) break;
		}
		expect(blocked).not.toBeNull();
		expect(blocked?.status).toBe(429);
	});

	it('bypasses shared limiter for play-token live TV stream traffic', () => {
		const userAgent = `live-play-token-${Date.now()}`;

		for (let i = 0; i < 80; i++) {
			const response = checkApiRateLimit(
				createEvent('/api/livetv/stream/lineup-1/segment.ts', {
					livePlayToken: true,
					userAgent
				})
			);
			expect(response).toBeNull();
		}
	});

	it('bypasses shared limiter for validated streaming api-key traffic', () => {
		const userAgent = `streaming-api-key-${Date.now()}`;

		for (let i = 0; i < 80; i++) {
			const response = checkApiRateLimit(
				createEvent('/api/streaming/session/movie/123/master.m3u8', {
					apiKey: true,
					userAgent
				})
			);
			expect(response).toBeNull();
		}
	});

	describe('pictures and live connections of a signed-in user', () => {
		type Options = Parameters<typeof createEvent>[1];

		/** Sends `count` requests and returns how many were let through. */
		function send(pathname: string, count: number, options: Options): number {
			let allowed = 0;
			for (let i = 0; i < count; i++) {
				const event = createEvent(pathname, { authenticatedUser: true, ...options });
				if (checkApiRateLimit(event) === null) allowed++;
			}
			return allowed;
		}

		const poster = '/api/images/tmdb/w342/poster.jpg';
		const live = { accept: 'text/event-stream' };

		it.each([
			poster,
			'/api/logos/file/fr/one.png',
			'/api/music/albums/a1/cover',
			'/api/music/artists/a1/image',
			'/api/music/cover/release/m1/250',
			'/api/user/avatar/u1'
		])('leaves the general quota alone for %s', (pathname) => {
			const userId = `images-${pathname}`;
			expect(send(pathname, 3500, { userId })).toBe(3500);
			expect(send('/api/library/movies', 1, { userId })).toBe(1);
		});

		it('still opens live connections once the general quota is used up', () => {
			const userId = 'general-used-up';
			expect(send('/api/library/movies', 3001, { userId })).toBe(3000);
			expect(send('/api/dashboard/stream', 1, { userId, ...live })).toBe(1);
			expect(send(poster, 1, { userId })).toBe(1);
		});

		it('caps pictures and live connections as well', () => {
			const userId = 'own-ceilings';
			expect(send(poster, 15001, { userId })).toBe(15000);
			expect(send('/api/dashboard/stream', 1001, { userId, ...live })).toBe(1000);
			expect(send('/api/library/movies', 1, { userId })).toBe(1);
		});

		it('counts a joined live connection once, not once per stream', () => {
			const userId = 'joined';
			const inner = { userId, ...live, isSubRequest: true };
			expect(send('/api/activity/stream', 1500, inner)).toBe(1500);
			expect(send('/api/live', 1001, { userId, ...live })).toBe(1000);
			expect(send('/api/library/movies', 3001, { userId, isSubRequest: true })).toBe(3000);
		});

		it('counts a change to a picture route with the general quota', () => {
			const userId = 'avatar-change';
			expect(send('/api/user/avatar/u1', 3001, { userId, method: 'DELETE' })).toBe(3000);
		});

		it('keeps the anonymous ceiling for visitors who are not signed in', () => {
			const visitor = { authenticatedUser: false, forwardedFor: '203.0.113.50' };
			expect(send(poster, 101, visitor)).toBe(100);
			expect(send('/api/dashboard/stream', 1, { ...visitor, ...live })).toBe(0);
		});

		it('announces the ceiling that is applied', () => {
			const userId = 'headers';
			const announced = (pathname: string, options: Options = {}) => {
				const event = createEvent(pathname, { authenticatedUser: true, userId, ...options });
				checkApiRateLimit(event);
				const { headers } = applyRateLimitHeaders(event, new Response('ok'));
				return [headers.get('X-RateLimit-Limit'), headers.get('X-RateLimit-Remaining')];
			};
			expect(announced('/api/library/movies')).toEqual(['3000', '2999']);
			expect(announced(poster)).toEqual(['15000', '14999']);
			expect(announced('/api/dashboard/stream', live)).toEqual(['1000', '999']);
		});
	});
});
