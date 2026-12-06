/**
 * Per-host cool-down for Cloudflare browser solves.
 *
 * A browser solve launches a full headless browser. For a host whose
 * challenge never clears (or whose solve never finishes inside the search
 * timeout) every query paid for a new launch, and each episode search sends
 * several query variants, so a dead indexer kept the CPU busy for nothing.
 * The indexer health tracker does not catch this case: the search times out
 * before the solve reports, and timeouts are deliberately not counted as
 * indexer failures.
 *
 * After a few solves in a row that did not succeed, the host gets a
 * cool-down with exponential back-off; once it ends, one more failure starts
 * the next, longer one. While it lasts the challenge is
 * reported straight away as a CloudflareProtectedError, which the indexer
 * health tracker does count, so the indexer is backed off as well. One
 * successful solve clears the record.
 *
 * In memory on purpose, like the solved-session memo next to it: after a
 * restart a host gets one fresh chance.
 */

import { BackoffCalculator } from '../status/BackoffCalculator.js';

/** Solves that may fail in a row before the host cools down. */
export const BROWSER_SOLVE_FAILURES_BEFORE_COOLDOWN = 3;

/** 15 minutes after the first streak, doubling up to 6 hours. */
const calculator = new BackoffCalculator(15 * 60_000, 6 * 60 * 60_000, 2);

interface HostSolveState {
	consecutiveFailures: number;
	/** How many cool-downs in a row this host has had, for the back-off. */
	cooldowns: number;
	coolingDownUntil?: number;
	lastSuccessAt?: number;
}

const states = new Map<string, HostSolveState>();

function normaliseHost(host: string): string {
	return host
		.trim()
		.toLowerCase()
		.replace(/^www\./, '');
}

/**
 * When the host's cool-down ends, or undefined when a browser solve may be
 * attempted now.
 */
export function browserSolveCooldownUntil(
	host: string,
	now: number = Date.now()
): number | undefined {
	const state = states.get(normaliseHost(host));
	if (!state?.coolingDownUntil) return undefined;
	return now < state.coolingDownUntil ? state.coolingDownUntil : undefined;
}

/** A solve for this host succeeded: forget its failures. */
export function recordBrowserSolveSuccess(host: string, now: number = Date.now()): void {
	states.set(normaliseHost(host), { consecutiveFailures: 0, cooldowns: 0, lastSuccessAt: now });
}

/**
 * A solve for this host did not succeed.
 *
 * An aborted solve counts too: a search timeout aborts it, and a solve that
 * cannot finish inside the timeout is as useless as one that fails. The one
 * exception is a solve aborted because a sibling request to the same host
 * succeeded after it started (early exit of the other query variants).
 *
 * @returns whether the failure was counted
 */
export function recordBrowserSolveFailure(
	host: string,
	startedAt: number,
	now: number = Date.now()
): boolean {
	const key = normaliseHost(host);
	const state = states.get(key) ?? { consecutiveFailures: 0, cooldowns: 0 };
	if (state.lastSuccessAt !== undefined && state.lastSuccessAt >= startedAt) {
		return false;
	}

	// Sibling solves that were already running when the cool-down started
	// finish into it; they must not stretch it again.
	if (state.coolingDownUntil !== undefined && now < state.coolingDownUntil) {
		return true;
	}

	state.consecutiveFailures += 1;
	// After a cool-down the host has had its chance: the first failure of the
	// next try starts the next, longer one.
	const threshold = state.cooldowns > 0 ? 1 : BROWSER_SOLVE_FAILURES_BEFORE_COOLDOWN;
	if (state.consecutiveFailures >= threshold) {
		state.cooldowns += 1;
		state.coolingDownUntil = now + calculator.calculate(state.cooldowns);
		state.consecutiveFailures = 0;
	}
	states.set(key, state);
	return true;
}

/** Test seam: forget every host. */
export function clearBrowserSolveCooldowns(): void {
	states.clear();
}
