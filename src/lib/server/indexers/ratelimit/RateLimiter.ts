/**
 * Sliding window rate limiter.
 *
 * Holds the times of the requests within the window, including the ones that
 * are booked for later: a request takes its slot before it goes out, so several
 * that wait at the same time leave one after the other instead of all at once.
 */

import { type RateLimitConfig, DEFAULT_RATE_LIMIT } from './types';

export class RateLimiter {
	/** Ascending; times ahead of now are booked. */
	private requestTimestamps: number[] = [];

	constructor(private config: RateLimitConfig = DEFAULT_RATE_LIMIT) {}

	/** Check if a request can proceed without hitting the limit */
	canProceed(): boolean {
		return this.getWaitTime() === 0;
	}

	/** Get wait time until next request can proceed (ms), 0 if ready */
	getWaitTime(): number {
		this.cleanup();
		const limit = this.getLimit();
		if (this.requestTimestamps.length < limit) return 0;

		// The window has room again once all but `limit - 1` requests have left it.
		const leaves = this.requestTimestamps[this.requestTimestamps.length - limit];
		return Math.max(0, leaves + this.config.periodMs - Date.now());
	}

	/** Record a request that goes out now, or book one for a later time */
	recordRequest(at: number = Date.now()): void {
		let index = this.requestTimestamps.length;
		while (index > 0 && this.requestTimestamps[index - 1] > at) index--;
		this.requestTimestamps.splice(index, 0, at);
	}

	/** Give back the slot of a request that did not go out */
	releaseRequest(at: number): void {
		const index = this.requestTimestamps.lastIndexOf(at);
		if (index !== -1) this.requestTimestamps.splice(index, 1);
	}

	/** Get current request count in window */
	getCurrentCount(): number {
		this.cleanup();
		return this.requestTimestamps.length;
	}

	/** Get remaining requests before hitting limit */
	getRemainingRequests(): number {
		return Math.max(0, this.getLimit() - this.getCurrentCount());
	}

	/** Check if currently rate limited */
	isRateLimited(): boolean {
		return !this.canProceed();
	}

	/** Reset the rate limiter */
	reset(): void {
		this.requestTimestamps = [];
	}

	/** Update configuration */
	updateConfig(config: RateLimitConfig): void {
		this.config = config;
	}

	/** Get current configuration */
	getConfig(): RateLimitConfig {
		return { ...this.config };
	}

	private getLimit(): number {
		return Math.max(1, this.config.requests + (this.config.burst ?? 0));
	}

	/** Remove old timestamps outside the period window */
	private cleanup(): void {
		const cutoff = Date.now() - this.config.periodMs;
		this.requestTimestamps = this.requestTimestamps.filter((ts) => ts > cutoff);
	}
}
