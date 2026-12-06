/**
 * Pending challenges: opaque handles, bound to purpose, single use, and a cap
 * that fails the newcomer instead of evicting somebody's live sign-in.
 */

import { beforeEach, describe, expect, it } from 'vitest';
import { pendingChallenges, PendingCapacityError } from './pending.js';

beforeEach(() => {
	pendingChallenges.clear();
});

describe('pending challenges', () => {
	it('hands out an opaque handle and the expiry it was given', () => {
		const { handle, expiresAt } = pendingChallenges.register({
			provider: 'plex',
			owner: { kind: 'sign-in' },
			ttlMs: 60_000,
			poll: async () => ({ status: 'pending' })
		});
		expect(handle).toMatch(/^[A-Za-z0-9_-]{43}$/);
		expect(expiresAt).toBeGreaterThan(Date.now());
	});

	it('reports pending, then hands the value out exactly once', async () => {
		const { handle } = pendingChallenges.register({
			provider: 'plex',
			owner: { kind: 'sign-in' },
			ttlMs: 60_000,
			poll: async () => ({ status: 'ready', value: 'token-1' })
		});

		expect(await pendingChallenges.poll(handle, { kind: 'sign-in' })).toEqual({
			status: 'ready',
			value: 'token-1'
		});
		expect(await pendingChallenges.poll(handle, { kind: 'sign-in' })).toEqual({
			status: 'expired'
		});
	});

	it('refuses a handle used for the wrong purpose or by the wrong account', async () => {
		const { handle } = pendingChallenges.register({
			provider: 'plex',
			owner: { kind: 'link', userId: 'user-a' },
			ttlMs: 60_000,
			poll: async () => ({ status: 'ready', value: 'token-1' })
		});

		expect(await pendingChallenges.poll(handle, { kind: 'sign-in' })).toEqual({
			status: 'expired'
		});
		expect(await pendingChallenges.poll(handle, { kind: 'link', userId: 'user-b' })).toEqual({
			status: 'expired'
		});
		expect(await pendingChallenges.poll(handle, { kind: 'link', userId: 'user-a' })).toEqual({
			status: 'ready',
			value: 'token-1'
		});
	});

	it('drops an expired challenge and leaves live ones alone', async () => {
		const short = pendingChallenges.register({
			provider: 'jellyfin',
			owner: { kind: 'sign-in' },
			ttlMs: -1,
			poll: async () => ({ status: 'pending' })
		});
		const long = pendingChallenges.register({
			provider: 'jellyfin',
			owner: { kind: 'sign-in' },
			ttlMs: 60_000,
			poll: async () => ({ status: 'ready', value: 'ok' })
		});

		expect(await pendingChallenges.poll(short.handle, { kind: 'sign-in' })).toEqual({
			status: 'expired'
		});
		expect(await pendingChallenges.poll(long.handle, { kind: 'sign-in' })).toEqual({
			status: 'ready',
			value: 'ok'
		});
	});

	it('fails the newcomer at the cap instead of evicting an in-flight sign-in', async () => {
		const first = pendingChallenges.register({
			provider: 'plex',
			owner: { kind: 'sign-in' },
			ttlMs: 60_000,
			poll: async () => ({ status: 'ready', value: 'first' })
		});

		for (let i = 0; i < 499; i += 1) {
			pendingChallenges.register({
				provider: 'plex',
				owner: { kind: 'sign-in' },
				ttlMs: 60_000,
				poll: async () => ({ status: 'pending' })
			});
		}

		expect(() =>
			pendingChallenges.register({
				provider: 'plex',
				owner: { kind: 'sign-in' },
				ttlMs: 60_000,
				poll: async () => ({ status: 'pending' })
			})
		).toThrow(PendingCapacityError);

		// The oldest entry is still usable: that is the whole point.
		expect(await pendingChallenges.poll(first.handle, { kind: 'sign-in' })).toEqual({
			status: 'ready',
			value: 'first'
		});
	});
});
