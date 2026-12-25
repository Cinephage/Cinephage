/**
 * Pending interactive challenges (Plex PIN, Jellyfin Quick Connect), held
 * server-side.
 *
 * The browser only ever receives an opaque handle. Whatever the provider needs
 * to complete the exchange (a PIN id, a Quick Connect secret) stays in this
 * process, bound to the purpose it was created for, so only the tab that
 * started the flow can finish it.
 *
 * Bounding rule: expired entries are pruned; live ones are never evicted to
 * make room. At the cap the newcomer is refused, because dropping the oldest
 * would let a later arrival flush somebody else's in-flight sign-in.
 */

import { randomBytes } from 'node:crypto';

const MAX_PENDING = 500;

export type PendingOwner =
	| { kind: 'sign-in' }
	| { kind: 'link'; userId: string }
	/** Linking a watchlist, whose token is kept: never the same as signing in. */
	| { kind: 'watchlist'; userId: string };

export type PendingPoll<T> =
	{ status: 'pending' } | { status: 'expired' } | { status: 'ready'; value: T };

export class PendingCapacityError extends Error {
	constructor(readonly retryAfterSeconds: number) {
		super('Too many sign-in attempts in flight.');
		this.name = 'PendingCapacityError';
	}
}

interface PendingEntry {
	provider: string;
	owner: PendingOwner;
	expiresAt: number;
	poll: () => Promise<PendingPoll<unknown>>;
}

function sameOwner(a: PendingOwner, b: PendingOwner): boolean {
	if (a.kind !== b.kind) return false;
	return a.kind === 'sign-in' || a.userId === (b as { userId: string }).userId;
}

class PendingChallengeService {
	private readonly pending = new Map<string, PendingEntry>();

	private prune(now: number): void {
		for (const [handle, entry] of this.pending) {
			if (entry.expiresAt <= now) this.pending.delete(handle);
		}
	}

	private capacityError(now: number): PendingCapacityError {
		let soonest = now + 60_000;
		for (const entry of this.pending.values()) {
			if (entry.expiresAt < soonest) soonest = entry.expiresAt;
		}
		return new PendingCapacityError(Math.max(1, Math.ceil((soonest - now) / 1000)));
	}

	/**
	 * Register a challenge. `handle` is only passed by server-side callers whose
	 * client addresses the flow by its own key (the media-server link route
	 * polls by userId+serverId); browser flows get an unguessable random handle.
	 */
	register<T>(input: {
		provider: string;
		owner: PendingOwner;
		ttlMs: number;
		handle?: string;
		poll: () => Promise<PendingPoll<T>>;
	}): { handle: string; expiresAt: number } {
		const now = Date.now();
		this.prune(now);
		if (this.pending.size >= MAX_PENDING) {
			throw this.capacityError(now);
		}

		const handle = input?.handle ?? randomBytes(32).toString('base64url');
		const expiresAt = now + input.ttlMs;
		this.pending.set(handle, {
			provider: input.provider,
			owner: input.owner,
			expiresAt,
			poll: input.poll as () => Promise<PendingPoll<unknown>>
		});
		return { handle, expiresAt };
	}

	/** Poll a challenge. A ready challenge is consumed: it works exactly once. */
	async poll<T>(handle: string, owner: PendingOwner): Promise<PendingPoll<T>> {
		const entry = this.pending.get(handle);
		if (!entry || !sameOwner(entry.owner, owner)) {
			return { status: 'expired' };
		}
		if (entry.expiresAt <= Date.now()) {
			this.pending.delete(handle);
			return { status: 'expired' };
		}

		const result = await entry.poll();
		if (result.status !== 'pending') {
			this.pending.delete(handle);
		}
		return result as PendingPoll<T>;
	}

	cancel(handle: string): void {
		this.pending.delete(handle);
	}

	/** Test seam. */
	clear(): void {
		this.pending.clear();
	}

	get size(): number {
		return this.pending.size;
	}
}

export const pendingChallenges = new PendingChallengeService();
