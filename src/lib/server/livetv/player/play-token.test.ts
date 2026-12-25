import { afterEach, describe, expect, it } from 'vitest';
import {
	LIVE_PLAY_TOKEN_TTL_SECONDS,
	liveStreamLineupIdFromPath,
	mintLivePlayToken,
	verifyLivePlayToken
} from './play-token.js';

const ORIGINAL_SECRET = process.env.BETTER_AUTH_SECRET;

afterEach(() => {
	if (ORIGINAL_SECRET === undefined) delete process.env.BETTER_AUTH_SECRET;
	else process.env.BETTER_AUTH_SECRET = ORIGINAL_SECRET;
});

describe('live play token', () => {
	const claims = { userId: 'user-1', lineupItemId: 'item-1', sessionId: 'ps_abc' };
	const now = 2_000_000_000;

	it('round-trips its claims and expiry', () => {
		const { token, expiresAt } = mintLivePlayToken({ ...claims, expiresAt: now + 600 });

		expect(token.startsWith('p1.')).toBe(true);
		expect(expiresAt).toBe(now + 600);
		expect(verifyLivePlayToken(token, now)).toEqual({
			valid: true,
			payload: { ...claims, expiresAt: now + 600 }
		});
	});

	it('defaults the expiry to the token TTL', () => {
		const before = Math.floor(Date.now() / 1000);
		const { expiresAt } = mintLivePlayToken(claims);
		const after = Math.floor(Date.now() / 1000);

		expect(expiresAt).toBeGreaterThanOrEqual(before + LIVE_PLAY_TOKEN_TTL_SECONDS);
		expect(expiresAt).toBeLessThanOrEqual(after + LIVE_PLAY_TOKEN_TTL_SECONDS);
	});

	it('rejects a tampered payload', () => {
		const { token } = mintLivePlayToken({ ...claims, expiresAt: now + 600 });
		const [prefix, , signature] = token.split('.');
		const forgedPayload = Buffer.from(
			JSON.stringify({ ...claims, lineupItemId: 'item-2', expiresAt: now + 600 })
		).toString('base64url');

		expect(verifyLivePlayToken(`${prefix}.${forgedPayload}.${signature}`, now)).toEqual({
			valid: false,
			reason: 'signature'
		});
	});

	it('rejects an expired token', () => {
		const { token } = mintLivePlayToken({ ...claims, expiresAt: now + 600 });

		expect(verifyLivePlayToken(token, now + 600)).toEqual({ valid: false, reason: 'expired' });
	});

	it('rejects malformed tokens', () => {
		for (const token of [null, undefined, '', 'p1', 'p1.only-two', 'p1.a.b.c', 'p2.abc.def']) {
			expect(verifyLivePlayToken(token, now), String(token)).toEqual({
				valid: false,
				reason: 'malformed'
			});
		}
	});

	it('rejects a token signed under a different secret', () => {
		process.env.BETTER_AUTH_SECRET = 'secret-one';
		const { token } = mintLivePlayToken({ ...claims, expiresAt: now + 600 });

		process.env.BETTER_AUTH_SECRET = 'secret-two';
		expect(verifyLivePlayToken(token, now)).toEqual({ valid: false, reason: 'signature' });
	});
});

describe('liveStreamLineupIdFromPath', () => {
	it('extracts the lineup item from the stream routes', () => {
		expect(liveStreamLineupIdFromPath('/api/livetv/stream/item-1')).toBe('item-1');
		expect(liveStreamLineupIdFromPath('/api/livetv/stream/item-1.ts')).toBe('item-1');
		expect(liveStreamLineupIdFromPath('/api/livetv/stream/item-1/segment.ts')).toBe('item-1');
		expect(liveStreamLineupIdFromPath('/api/livetv/stream/item%201')).toBe('item 1');
	});

	it('returns null outside the stream routes', () => {
		expect(liveStreamLineupIdFromPath('/api/livetv/playlist.m3u')).toBeNull();
		expect(liveStreamLineupIdFromPath('/api/livetv/stream/')).toBeNull();
		expect(liveStreamLineupIdFromPath('/api/discover')).toBeNull();
	});
});
