/**
 * Edge detection for "something needs you" notifications.
 *
 * Health and disk checks run on every request / every sweep, but a
 * notification must fire once when a thing *becomes* unhealthy, not on every
 * check that finds it still unhealthy. Each check reduces what it sees to a
 * signal, and the latch turns a stream of signals into single alerts:
 *
 * - `unhealthy` trips the latch (alerting only if it was armed);
 * - `recovered` re-arms it;
 * - `neutral` changes nothing - the hysteresis band between the two, so a
 *   value hovering around one threshold cannot alert on every wobble.
 */

export type TransitionSignal = 'unhealthy' | 'recovered' | 'neutral';

export class TransitionLatch {
	private readonly tripped = new Set<string>();
	private readonly seen = new Set<string>();

	/**
	 * Feeds one observation. Returns true exactly when `key` crosses into
	 * unhealthy from an armed state.
	 *
	 * `previous` is the signal the key had before this process first saw it
	 * (e.g. the health persisted in the database). It seeds the latch, so a
	 * restart does not re-alert for something that was already unhealthy.
	 */
	observe(key: string, signal: TransitionSignal, previous?: TransitionSignal): boolean {
		if (!this.seen.has(key)) {
			this.seen.add(key);
			if (previous === 'unhealthy') this.tripped.add(key);
		}

		if (signal === 'recovered') {
			this.tripped.delete(key);
			return false;
		}
		if (signal === 'unhealthy') {
			if (this.tripped.has(key)) return false;
			this.tripped.add(key);
			return true;
		}
		return false;
	}

	isTripped(key: string): boolean {
		return this.tripped.has(key);
	}

	/** Drops a key whose subject was deleted. */
	forget(key: string): void {
		this.tripped.delete(key);
		this.seen.delete(key);
	}

	clear(): void {
		this.tripped.clear();
		this.seen.clear();
	}
}

type HealthLike = 'healthy' | 'warning' | 'failing' | 'disabled';

/**
 * Indexer health → signal. `failing` and an automatic disable are unhealthy;
 * only a fully recovered indexer (healthy with no failures left) re-arms.
 * Recovery is gradual (each success removes one failure), so requiring zero
 * failures is the hysteresis: a flaky indexer flipping failing → healthy →
 * failing does not alert every time. A manual disable is the admin's own
 * choice, never an issue to report.
 */
export function indexerHealthSignal(
	health: HealthLike,
	consecutiveFailures: number,
	disabledReason?: string | null
): TransitionSignal {
	if (health === 'disabled') {
		return disabledReason === 'manual' || disabledReason == null ? 'neutral' : 'unhealthy';
	}
	if (health === 'failing') return 'unhealthy';
	if (health === 'healthy' && consecutiveFailures === 0) return 'recovered';
	return 'neutral';
}

/**
 * Download client health → signal. `failing` is unhealthy; a success resets
 * the client to `healthy` outright, which re-arms; `warning` is the band in
 * between.
 */
export function downloadClientHealthSignal(
	health: HealthLike | null | undefined
): TransitionSignal {
	if (health === 'failing') return 'unhealthy';
	if (health === 'healthy' || health == null) return 'recovered';
	return 'neutral';
}

/** Free space must climb this far above the threshold before a folder re-arms. */
export const LOW_DISK_HYSTERESIS_RATIO = 0.1;

/**
 * Root folder free space → signal. Below the threshold is unhealthy; it only
 * recovers once free space is back above threshold + 10%. A folder whose size
 * could not be read (0 total) reports nothing rather than "0 bytes free".
 */
export function lowDiskSignal(
	freeBytes: number | null | undefined,
	totalBytes: number | null | undefined,
	thresholdBytes: number
): TransitionSignal {
	if (thresholdBytes <= 0) return 'recovered';
	if (freeBytes == null || !Number.isFinite(freeBytes)) return 'neutral';
	if (totalBytes != null && totalBytes <= 0) return 'neutral';
	if (freeBytes < thresholdBytes) return 'unhealthy';
	if (freeBytes >= thresholdBytes * (1 + LOW_DISK_HYSTERESIS_RATIO)) return 'recovered';
	return 'neutral';
}

/**
 * Pass/fail check result → signal, for integrations whose background check
 * only records the last outcome (media server tests, EPG syncs). A failure is
 * unhealthy, a success re-arms, and "never checked" says nothing.
 */
export function checkResultSignal(success: boolean | null | undefined): TransitionSignal {
	if (success === true) return 'recovered';
	if (success === false) return 'unhealthy';
	return 'neutral';
}

/** Consecutive failures needed before a failure streak counts as an issue. */
export const FAILURE_STREAK_THRESHOLD = 3;

/**
 * Consecutive failure count → signal, for integrations that fail one request at
 * a time (subtitle providers). One or two misses are routine; a streak of
 * {@link FAILURE_STREAK_THRESHOLD} is unhealthy, and only a clean success
 * (count back to zero) re-arms.
 */
export function failureStreakSignal(
	consecutiveFailures: number | null | undefined,
	threshold = FAILURE_STREAK_THRESHOLD
): TransitionSignal {
	const failures = consecutiveFailures ?? 0;
	if (failures >= threshold) return 'unhealthy';
	if (failures <= 0) return 'recovered';
	return 'neutral';
}
