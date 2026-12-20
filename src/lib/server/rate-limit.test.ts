import type { RequestEvent } from '@sveltejs/kit';
import { describe, expect, it } from 'vitest';

import { checkApiRateLimit } from './rate-limit.js';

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
	} = {}
): RequestEvent {
	const headers: Record<string, string> = {
		'user-agent': options.userAgent ?? 'vitest-agent'
	};
	if (options.forwardedFor) headers['x-forwarded-for'] = options.forwardedFor;
	const request = new Request(`http://localhost${pathname}`, { headers });

	return {
		request,
		url: new URL(request.url),
		locals: {
			correlationId: 'test-correlation-id',
			user: options.authenticatedUser
				? ({
						id: 'test-user',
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
});
