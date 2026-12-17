/** HMAC-signed playback tokens for the player Live TV contract. */

import { createHmac, timingSafeEqual } from 'node:crypto';
import { getAuthSecret } from '#lib/server/auth/secret.js';

export const LIVE_PLAY_TOKEN_PREFIX = 'p1';
export const LIVE_PLAY_TOKEN_TTL_SECONDS = 60 * 60;

export interface LivePlayTokenPayload {
	userId: string;
	lineupItemId: string;
	sessionId: string;
	/** Unix seconds. */
	expiresAt: number;
}

function signingKey(): Buffer {
	return createHmac('sha256', getAuthSecret()).update('cinephage:livetv:play:v1').digest();
}

function sign(encoded: string): Buffer {
	return createHmac('sha256', signingKey()).update(`${LIVE_PLAY_TOKEN_PREFIX}.${encoded}`).digest();
}

export interface MintedLivePlayToken {
	token: string;
	expiresAt: number;
}

export function mintLivePlayToken(
	input: Omit<LivePlayTokenPayload, 'expiresAt'> & { expiresAt?: number }
): MintedLivePlayToken {
	const expiresAt = input.expiresAt ?? Math.floor(Date.now() / 1000) + LIVE_PLAY_TOKEN_TTL_SECONDS;
	const payload: LivePlayTokenPayload = {
		userId: input.userId,
		lineupItemId: input.lineupItemId,
		sessionId: input.sessionId,
		expiresAt
	};
	const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url');
	const token = `${LIVE_PLAY_TOKEN_PREFIX}.${encoded}.${sign(encoded).toString('base64url')}`;
	return { token, expiresAt };
}

export type LivePlayTokenVerdict =
	| { valid: true; payload: LivePlayTokenPayload }
	| { valid: false; reason: 'malformed' | 'signature' | 'expired' };

export function verifyLivePlayToken(
	token: string | null | undefined,
	nowSeconds: number = Math.floor(Date.now() / 1000)
): LivePlayTokenVerdict {
	if (!token) return { valid: false, reason: 'malformed' };
	const parts = token.split('.');
	if (parts.length !== 3 || parts[0] !== LIVE_PLAY_TOKEN_PREFIX) {
		return { valid: false, reason: 'malformed' };
	}
	const encoded = parts[1]!;
	const provided = Buffer.from(parts[2]!, 'base64url');
	const expected = sign(encoded);
	if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) {
		return { valid: false, reason: 'signature' };
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
	} catch {
		return { valid: false, reason: 'malformed' };
	}
	if (
		!parsed ||
		typeof parsed !== 'object' ||
		typeof (parsed as LivePlayTokenPayload).userId !== 'string' ||
		typeof (parsed as LivePlayTokenPayload).lineupItemId !== 'string' ||
		typeof (parsed as LivePlayTokenPayload).sessionId !== 'string' ||
		typeof (parsed as LivePlayTokenPayload).expiresAt !== 'number'
	) {
		return { valid: false, reason: 'malformed' };
	}

	const payload = parsed as LivePlayTokenPayload;
	if (payload.expiresAt <= nowSeconds) return { valid: false, reason: 'expired' };
	return { valid: true, payload };
}

/** The lineup item id a live stream request path addresses (`/api/livetv/stream/<id>[...]`). */
export function liveStreamLineupIdFromPath(routePath: string): string | null {
	const prefix = '/api/livetv/stream/';
	if (!routePath.startsWith(prefix)) return null;
	const segment = routePath.slice(prefix.length).split('/')[0];
	if (!segment) return null;
	const withoutTs = segment.endsWith('.ts') ? segment.slice(0, -3) : segment;
	try {
		return decodeURIComponent(withoutTs);
	} catch {
		return withoutTs;
	}
}
