/**
 * TV / device-code pairing store (in-memory, short-lived).
 *
 * A TV that cannot type a password starts a pairing: the server shows a 6
 * character code and keeps a secret poll token for the TV. A signed-in phone
 * or browser approves the code; the TV's next poll consumes the approved
 * record exactly once and the plugin issues a normal better-auth session.
 */

import { randomBytes, randomInt } from 'node:crypto';

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const CODE_LENGTH = 6;
export const PAIRING_TTL_MS = 5 * 60 * 1000;
const MAX_PENDING = 100;

export interface DevicePairingStart {
	code: string;
	pollToken: string;
	expiresAt: number;
}

export type PairingPollResult =
	| { status: 'pending' }
	| { status: 'approved'; userId: string }
	| { status: 'expired' }
	| { status: 'invalid' };

interface PairingRecord {
	code: string;
	pollToken: string;
	createdAt: number;
	expiresAt: number;
	approvedUserId: string | null;
}

const byCode = new Map<string, PairingRecord>();
const byToken = new Map<string, PairingRecord>();

export class PairingCapacityError extends Error {
	constructor() {
		super('Too many pairing codes are pending; try again shortly.');
		this.name = 'PairingCapacityError';
	}
}

export function normalizePairingCode(input: unknown): string {
	if (typeof input !== 'string') return '';
	return input
		.trim()
		.toUpperCase()
		.replace(/[^A-Z0-9]/g, '');
}

function remove(record: PairingRecord): void {
	byCode.delete(record.code);
	byToken.delete(record.pollToken);
}

function purgeExpired(now: number): void {
	for (const record of [...byToken.values()]) {
		if (now > record.expiresAt) remove(record);
	}
}

function generateCode(): string {
	for (let attempt = 0; attempt < 50; attempt += 1) {
		let code = '';
		for (let i = 0; i < CODE_LENGTH; i += 1) {
			code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
		}
		if (!byCode.has(code)) return code;
	}
	throw new PairingCapacityError();
}

export function clearDevicePairings(): void {
	byCode.clear();
	byToken.clear();
}

export function startDevicePairing(now = Date.now()): DevicePairingStart {
	purgeExpired(now);
	if (byToken.size >= MAX_PENDING) throw new PairingCapacityError();
	const code = generateCode();
	const pollToken = randomBytes(24).toString('base64url');
	const expiresAt = now + PAIRING_TTL_MS;
	const record: PairingRecord = {
		code,
		pollToken,
		createdAt: now,
		expiresAt,
		approvedUserId: null
	};
	byCode.set(code, record);
	byToken.set(pollToken, record);
	return { code, pollToken, expiresAt };
}

export type ApprovePairingResult = 'approved' | 'invalid' | 'expired';

export function approveDevicePairing(
	rawCode: unknown,
	userId: string,
	now = Date.now()
): ApprovePairingResult {
	const code = normalizePairingCode(rawCode);
	const record = byCode.get(code);
	if (!record) return 'invalid';
	if (now > record.expiresAt) {
		remove(record);
		return 'expired';
	}
	// The first approval is binding until the TV polls (and consumes the code):
	// a second signed-in user who sees the shown code must not be able to
	// re-bind the pending pairing to their own account.
	if (record.approvedUserId === null) {
		record.approvedUserId = userId;
	}
	return 'approved';
}

/**
 * Poll for a TV. Pending stays pending; approved is consumed atomically (a
 * second poll cannot issue another session); expired/invalid never sign in.
 */
export function pollDevicePairing(pollToken: unknown, now = Date.now()): PairingPollResult {
	if (typeof pollToken !== 'string' || pollToken.length < 10) return { status: 'invalid' };
	const record = byToken.get(pollToken);
	if (!record) return { status: 'invalid' };
	if (now > record.expiresAt) {
		remove(record);
		return { status: 'expired' };
	}
	if (record.approvedUserId === null) return { status: 'pending' };
	const userId = record.approvedUserId;
	remove(record);
	return { status: 'approved', userId };
}
