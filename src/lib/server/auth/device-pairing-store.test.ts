import { describe, it, expect, beforeEach } from 'vitest';
import {
	approveDevicePairing,
	clearDevicePairings,
	PAIRING_TTL_MS,
	pollDevicePairing,
	startDevicePairing
} from './device-pairing-store.js';

beforeEach(() => clearDevicePairings());

describe('device pairing store', () => {
	it('starts a pairing with a 6 character code and polls pending', () => {
		const now = 1_000_000;
		const started = startDevicePairing(now);
		expect(started.code).toMatch(/^[A-Z0-9]{6}$/);
		expect(started.pollToken.length).toBeGreaterThanOrEqual(20);
		expect(started.expiresAt).toBe(now + PAIRING_TTL_MS);
		expect(pollDevicePairing(started.pollToken, now + 10)).toEqual({ status: 'pending' });
	});

	it('approves the code by a signed-in user and consumes it once on poll', () => {
		const now = 2_000_000;
		const started = startDevicePairing(now);
		expect(approveDevicePairing('nope!!', 'user-1', now)).toBe('invalid');
		expect(approveDevicePairing(started.code.toLowerCase(), 'user-1', now + 5)).toBe('approved');
		expect(pollDevicePairing(started.pollToken, now + 10)).toEqual({
			status: 'approved',
			userId: 'user-1'
		});
		// One-time: a replayed poll cannot mint a second session.
		expect(pollDevicePairing(started.pollToken, now + 20)).toEqual({ status: 'invalid' });
	});

	it('expires codes, rejects approval and poll after the TTL', () => {
		const now = 3_000_000;
		const late = now + PAIRING_TTL_MS + 1;

		const a = startDevicePairing(now);
		expect(pollDevicePairing(a.pollToken, late)).toEqual({ status: 'expired' });
		// Once expired the code is gone, so approval is invalid afterwards.
		expect(approveDevicePairing(a.code, 'user-1', late)).toBe('invalid');

		const b = startDevicePairing(now);
		expect(approveDevicePairing(b.code, 'user-1', late)).toBe('expired');

		const c = startDevicePairing(now);
		expect(approveDevicePairing(c.code, 'user-2', now + 1)).toBe('approved');
		expect(pollDevicePairing(c.pollToken, late)).toEqual({ status: 'expired' });
	});

	it('keeps the first approval binding until the TV polls and consumes the code', () => {
		const now = 4_000_000;
		const started = startDevicePairing(now);
		expect(approveDevicePairing(started.code, 'user-1', now + 1)).toBe('approved');
		expect(approveDevicePairing(started.code, 'user-2', now + 2)).toBe('approved');
		expect(pollDevicePairing(started.pollToken, now + 3)).toEqual({
			status: 'approved',
			userId: 'user-1'
		});
	});

	it('rejects malformed or unknown poll tokens', () => {
		expect(pollDevicePairing('short')).toEqual({ status: 'invalid' });
		expect(pollDevicePairing('x'.repeat(30))).toEqual({ status: 'invalid' });
		expect(pollDevicePairing(undefined)).toEqual({ status: 'invalid' });
	});
});
