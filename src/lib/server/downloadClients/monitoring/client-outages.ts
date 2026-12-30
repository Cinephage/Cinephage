/**
 * Remembers which download clients cannot be reached, so that a client that is
 * switched off is reported once instead of on every poll.
 */
export class ClientOutages {
	private readonly outages = new Map<string, { message: string; since: number }>();

	/** True when this failure is news: the client worked before, or it now fails differently. */
	failed(clientId: string, message: string, now = Date.now()): boolean {
		const known = this.outages.get(clientId);
		if (known?.message === message) return false;
		this.outages.set(clientId, { message, since: known?.since ?? now });
		return true;
	}

	isOut(clientId: string): boolean {
		return this.outages.has(clientId);
	}

	/** How long the client was away in milliseconds, or null when it was not. */
	recovered(clientId: string, now = Date.now()): number | null {
		const known = this.outages.get(clientId);
		if (!known) return null;
		this.outages.delete(clientId);
		return now - known.since;
	}

	/** Forget clients that were removed or disabled. */
	keepOnly(clientIds: Iterable<string>): void {
		const keep = new Set(clientIds);
		for (const id of this.outages.keys()) {
			if (!keep.has(id)) this.outages.delete(id);
		}
	}
}
