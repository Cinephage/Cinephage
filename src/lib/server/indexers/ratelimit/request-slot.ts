/**
 * The turn of one outgoing request under its indexer's and its host's limit.
 *
 * This is the only place where a request to an indexer is counted. Counting it
 * where a search starts, before each request and again after the answer made
 * every request use up two or three slots, so an indexer got half the rate it
 * is configured for, and one with a `requestdelay` waited it out twice.
 */

import { createChildLogger } from '#lib/logging/index.js';
import { getHostRateLimiter } from './HostRateLimiter';
import { getRateLimitRegistry } from './RateLimitRegistry';

const log = createChildLogger({ module: 'RateLimit' });

/**
 * Book the next free slot and wait for it. The slot is taken at once, so callers
 * that wait side by side get one turn each. When the signal aborts the wait, the
 * slot is given back and the call rejects with 'Aborted'.
 *
 * @returns how long the request waited, in ms
 */
export async function waitForRequestSlot(
	indexerId: string,
	url: string,
	signal?: AbortSignal
): Promise<number> {
	if (signal?.aborted) throw new Error('Aborted');

	const limiters = [
		getRateLimitRegistry().get(indexerId),
		getHostRateLimiter().getLimiterForUrl(url)
	];
	const waitMs = Math.max(...limiters.map((limiter) => limiter.getWaitTime()));
	const at = Date.now() + waitMs;
	for (const limiter of limiters) limiter.recordRequest(at);

	if (waitMs === 0) return 0;

	log.debug({ indexerId, waitMs }, 'Rate limited, waiting for a slot');
	await new Promise<void>((resolve, reject) => {
		const onAbort = () => {
			clearTimeout(timer);
			for (const limiter of limiters) limiter.releaseRequest(at);
			reject(new Error('Aborted'));
		};
		const timer = setTimeout(() => {
			signal?.removeEventListener('abort', onAbort);
			resolve();
		}, waitMs);
		signal?.addEventListener('abort', onAbort, { once: true });
	});
	return waitMs;
}
