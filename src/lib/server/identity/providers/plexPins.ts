/**
 * Pending Plex PIN sign-ins.
 *
 * The browser only ever receives an opaque random handle plus the Plex
 * approval URL. The plex.tv PIN id and the resulting auth token stay in this
 * process, so whoever holds the handle (the tab that started the flow) is the
 * only party that can complete it - and only for the purpose it was created
 * for (signing in, or linking one specific account).
 *
 * The pending state itself, including the bounding rules, lives in
 * identity/pending.ts so Plex and Jellyfin Quick Connect share one store.
 */

import { pendingChallenges } from '../pending.js';
import { buildPlexAuthUrl, checkPlexPin, createPlexPin } from './plexTv.js';

/** plex.tv PINs live ~15 minutes; give up a little sooner. */
const PIN_TTL_MS = 10 * 60 * 1000;

export type PlexPinPurpose = { kind: 'sign-in' } | { kind: 'link'; userId: string };

export type PlexPinPollResult =
	{ outcome: 'pending' } | { outcome: 'expired' } | { outcome: 'authorized'; authToken: string };

class PlexPinService {
	/**
	 * Create a PIN at plex.tv and register it here. Throws PendingCapacityError
	 * when too many sign-ins are already in flight - never evicts another one.
	 */
	async create(
		purpose: PlexPinPurpose
	): Promise<{ handle: string; authUrl: string; expiresAt: number }> {
		const pin = await createPlexPin();
		const { handle, expiresAt } = pendingChallenges.register<string>({
			provider: 'plex',
			owner: purpose,
			ttlMs: PIN_TTL_MS,
			poll: async () => {
				const status = await checkPlexPin(pin.id);
				if (status === null) return { status: 'expired' };
				if (status === 'pending') return { status: 'pending' };
				return { status: 'ready', value: status.authToken };
			}
		});
		return { handle, authUrl: await buildPlexAuthUrl(pin.code), expiresAt };
	}

	/**
	 * Poll a pending PIN. An authorized PIN is consumed: the token is handed
	 * out exactly once and the handle stops working.
	 */
	async poll(handle: string, purpose: PlexPinPurpose): Promise<PlexPinPollResult> {
		const result = await pendingChallenges.poll<string>(handle, purpose);
		if (result.status === 'pending') return { outcome: 'pending' };
		if (result.status === 'expired') return { outcome: 'expired' };
		return { outcome: 'authorized', authToken: result.value };
	}

	cancel(handle: string): void {
		pendingChallenges.cancel(handle);
	}

	/** Test seam: the store is process-wide, so this clears every provider. */
	clear(): void {
		pendingChallenges.clear();
	}
}

export const plexPinService = new PlexPinService();
