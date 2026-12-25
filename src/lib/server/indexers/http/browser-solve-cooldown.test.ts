import { afterEach, describe, expect, it } from 'vitest';
import {
	BROWSER_SOLVE_FAILURES_BEFORE_COOLDOWN,
	browserSolveCooldownUntil,
	clearBrowserSolveCooldowns,
	recordBrowserSolveFailure,
	recordBrowserSolveSuccess
} from './browser-solve-cooldown.js';

const HOST = 'www.blocked.example';

function failTimes(count: number, now: number) {
	for (let i = 0; i < count; i++) recordBrowserSolveFailure(HOST, now - 1000, now);
}

describe('browser-solve-cooldown', () => {
	afterEach(() => clearBrowserSolveCooldowns());

	it('lets a host be solved until it has failed several times in a row', () => {
		const now = Date.now();
		failTimes(BROWSER_SOLVE_FAILURES_BEFORE_COOLDOWN - 1, now);

		expect(browserSolveCooldownUntil(HOST, now)).toBeUndefined();
	});

	it('cools a host down after repeated failures, then lets it try again', () => {
		const now = Date.now();
		failTimes(BROWSER_SOLVE_FAILURES_BEFORE_COOLDOWN, now);

		const until = browserSolveCooldownUntil(HOST, now);
		expect(until).toBeGreaterThanOrEqual(now + 15 * 60_000);
		expect(browserSolveCooldownUntil(HOST, until! + 1)).toBeUndefined();
	});

	it('matches the host regardless of case or a www prefix', () => {
		const now = Date.now();
		failTimes(BROWSER_SOLVE_FAILURES_BEFORE_COOLDOWN, now);

		expect(browserSolveCooldownUntil('Blocked.Example', now)).toBeDefined();
		expect(browserSolveCooldownUntil('other.example', now)).toBeUndefined();
	});

	it('backs off longer when the host fails again after its cool-down', () => {
		const now = Date.now();
		failTimes(BROWSER_SOLVE_FAILURES_BEFORE_COOLDOWN, now);
		const firstUntil = browserSolveCooldownUntil(HOST, now)!;
		const firstLength = firstUntil - now;

		const later = firstUntil + 1;
		recordBrowserSolveFailure(HOST, later - 1000, later);

		const secondUntil = browserSolveCooldownUntil(HOST, later);
		expect(secondUntil).toBeDefined();
		expect(secondUntil! - later).toBeGreaterThan(firstLength);
	});

	it('does not stretch a cool-down with failures that land inside it', () => {
		const now = Date.now();
		failTimes(BROWSER_SOLVE_FAILURES_BEFORE_COOLDOWN, now);
		const until = browserSolveCooldownUntil(HOST, now);

		failTimes(2, now + 10);

		expect(browserSolveCooldownUntil(HOST, now + 10)).toBe(until);
	});

	it('forgets failures after a successful solve', () => {
		const now = Date.now();
		failTimes(BROWSER_SOLVE_FAILURES_BEFORE_COOLDOWN - 1, now);
		recordBrowserSolveSuccess(HOST, now + 1);
		// Started after the success, so these do count.
		failTimes(BROWSER_SOLVE_FAILURES_BEFORE_COOLDOWN - 1, now + 2000);

		expect(browserSolveCooldownUntil(HOST, now + 2000)).toBeUndefined();
	});

	it('does not count a solve cancelled because a sibling request succeeded', () => {
		const now = Date.now();
		const startedAt = now - 5000;
		recordBrowserSolveSuccess(HOST, now - 1000);

		expect(recordBrowserSolveFailure(HOST, startedAt, now)).toBe(false);
	});
});
