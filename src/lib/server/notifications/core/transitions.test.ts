import { describe, expect, it } from 'vitest';
import {
	FAILURE_STREAK_THRESHOLD,
	TransitionLatch,
	checkResultSignal,
	downloadClientHealthSignal,
	failureStreakSignal,
	indexerHealthSignal,
	lowDiskSignal
} from './transitions.js';

const GiB = 1024 ** 3;

describe('TransitionLatch', () => {
	it('alerts once on the transition, not on every unhealthy check', () => {
		const latch = new TransitionLatch();
		expect(latch.observe('a', 'unhealthy')).toBe(true);
		expect(latch.observe('a', 'unhealthy')).toBe(false);
		expect(latch.observe('a', 'unhealthy')).toBe(false);
	});

	it('re-arms only after a recovery', () => {
		const latch = new TransitionLatch();
		latch.observe('a', 'unhealthy');
		expect(latch.observe('a', 'neutral')).toBe(false);
		expect(latch.observe('a', 'unhealthy')).toBe(false);
		latch.observe('a', 'recovered');
		expect(latch.observe('a', 'unhealthy')).toBe(true);
	});

	it('tracks keys independently', () => {
		const latch = new TransitionLatch();
		expect(latch.observe('a', 'unhealthy')).toBe(true);
		expect(latch.observe('b', 'unhealthy')).toBe(true);
	});

	it('does not re-alert after restart for a subject already unhealthy', () => {
		const latch = new TransitionLatch();
		expect(latch.observe('a', 'unhealthy', 'unhealthy')).toBe(false);
		latch.observe('a', 'recovered');
		expect(latch.observe('a', 'unhealthy')).toBe(true);
	});

	it('uses the seed only on first sight', () => {
		const latch = new TransitionLatch();
		latch.observe('a', 'recovered', 'unhealthy');
		expect(latch.observe('a', 'unhealthy', 'unhealthy')).toBe(true);
	});

	it('forgets a deleted subject', () => {
		const latch = new TransitionLatch();
		latch.observe('a', 'unhealthy');
		latch.forget('a');
		expect(latch.observe('a', 'unhealthy')).toBe(true);
	});
});

describe('indexerHealthSignal', () => {
	it('treats failing and auto-disabled as unhealthy', () => {
		expect(indexerHealthSignal('failing', 2)).toBe('unhealthy');
		expect(indexerHealthSignal('disabled', 3, 'consecutive_failures')).toBe('unhealthy');
		expect(indexerHealthSignal('disabled', 0, 'quota_exceeded')).toBe('unhealthy');
	});

	it('ignores a manual disable', () => {
		expect(indexerHealthSignal('disabled', 0, 'manual')).toBe('neutral');
		expect(indexerHealthSignal('disabled', 0, undefined)).toBe('neutral');
	});

	it('recovers only with no failures left', () => {
		expect(indexerHealthSignal('healthy', 1)).toBe('neutral');
		expect(indexerHealthSignal('warning', 2)).toBe('neutral');
		expect(indexerHealthSignal('healthy', 0)).toBe('recovered');
	});

	it('does not alert twice for a flaky indexer that has not fully recovered', () => {
		const latch = new TransitionLatch();
		const sequence: Array<[Parameters<typeof indexerHealthSignal>[0], number]> = [
			['failing', 2],
			['healthy', 1],
			['failing', 2],
			['healthy', 1],
			['healthy', 0],
			['failing', 2]
		];
		const alerts = sequence.map(([health, failures]) =>
			latch.observe('idx', indexerHealthSignal(health, failures))
		);
		expect(alerts).toEqual([true, false, false, false, false, true]);
	});
});

describe('downloadClientHealthSignal', () => {
	it('maps failing / warning / healthy', () => {
		expect(downloadClientHealthSignal('failing')).toBe('unhealthy');
		expect(downloadClientHealthSignal('warning')).toBe('neutral');
		expect(downloadClientHealthSignal('healthy')).toBe('recovered');
		expect(downloadClientHealthSignal(null)).toBe('recovered');
	});
});

describe('lowDiskSignal', () => {
	const threshold = 10 * GiB;

	it('is unhealthy below the threshold', () => {
		expect(lowDiskSignal(9 * GiB, 100 * GiB, threshold)).toBe('unhealthy');
	});

	it('holds in the hysteresis band and recovers above it', () => {
		expect(lowDiskSignal(10.5 * GiB, 100 * GiB, threshold)).toBe('neutral');
		expect(lowDiskSignal(11 * GiB, 100 * GiB, threshold)).toBe('recovered');
	});

	it('ignores folders whose size could not be read', () => {
		expect(lowDiskSignal(0, 0, threshold)).toBe('neutral');
		expect(lowDiskSignal(null, null, threshold)).toBe('neutral');
	});

	it('treats a disabled threshold as always recovered', () => {
		expect(lowDiskSignal(0, 100 * GiB, 0)).toBe('recovered');
	});

	it('alerts once per crossing as free space wobbles around the threshold', () => {
		const latch = new TransitionLatch();
		const free = [12, 9.5, 10.2, 9.8, 10.9, 9.9, 11.5, 9];
		const alerts = free.map((gb) =>
			latch.observe('/media', lowDiskSignal(gb * GiB, 100 * GiB, threshold))
		);
		expect(alerts).toEqual([false, true, false, false, false, false, false, true]);
	});
});

describe('checkResultSignal', () => {
	it('maps a failed check to unhealthy, a passed one to recovered, none to neutral', () => {
		expect(checkResultSignal(false)).toBe('unhealthy');
		expect(checkResultSignal(true)).toBe('recovered');
		expect(checkResultSignal(null)).toBe('neutral');
		expect(checkResultSignal(undefined)).toBe('neutral');
	});
});

describe('failureStreakSignal', () => {
	it('is unhealthy from the threshold, recovered at zero, neutral in between', () => {
		expect(failureStreakSignal(0)).toBe('recovered');
		expect(failureStreakSignal(null)).toBe('recovered');
		expect(failureStreakSignal(1)).toBe('neutral');
		expect(failureStreakSignal(FAILURE_STREAK_THRESHOLD - 1)).toBe('neutral');
		expect(failureStreakSignal(FAILURE_STREAK_THRESHOLD)).toBe('unhealthy');
		expect(failureStreakSignal(1, 1)).toBe('unhealthy');
	});
});
