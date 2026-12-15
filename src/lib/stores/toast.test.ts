import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('$app/env', () => ({ browser: true }));

import { toasts } from './toast.svelte.js';

function ids() {
	return toasts.toasts.map((t) => t.id);
}

describe('toast store auto-dismiss', () => {
	beforeEach(() => {
		vi.useFakeTimers();
		toasts.clear();
	});

	afterEach(() => {
		toasts.clear();
		vi.useRealTimers();
	});

	it('dismisses a toast once its duration has elapsed', () => {
		const id = toasts.info('hello', { duration: 3000 });
		vi.advanceTimersByTime(2999);
		expect(ids()).toContain(id);
		vi.advanceTimersByTime(1);
		expect(ids()).not.toContain(id);
	});

	it('keeps a paused toast past its duration', () => {
		const id = toasts.info('hover me', { duration: 3000 });
		vi.advanceTimersByTime(1000);
		toasts.pause(id);
		vi.advanceTimersByTime(60_000);
		expect(ids()).toContain(id);
	});

	it('resumes with the time that was left', () => {
		const id = toasts.info('hover me', { duration: 5000 });
		vi.advanceTimersByTime(1000);
		toasts.pause(id);
		vi.advanceTimersByTime(10_000);
		toasts.resume(id);
		// 4000ms were left when paused.
		vi.advanceTimersByTime(3999);
		expect(ids()).toContain(id);
		vi.advanceTimersByTime(1);
		expect(ids()).not.toContain(id);
	});

	it('leaves at least 1.5s after resuming a nearly expired toast', () => {
		const id = toasts.info('almost gone', { duration: 3000 });
		vi.advanceTimersByTime(2900);
		toasts.pause(id);
		toasts.resume(id);
		vi.advanceTimersByTime(1499);
		expect(ids()).toContain(id);
		vi.advanceTimersByTime(1);
		expect(ids()).not.toContain(id);
	});

	it('ignores repeated pause and resume calls', () => {
		const id = toasts.info('twice', { duration: 3000 });
		toasts.pause(id);
		toasts.pause(id);
		toasts.resume(id);
		toasts.resume(id);
		vi.advanceTimersByTime(2999);
		expect(ids()).toContain(id);
		vi.advanceTimersByTime(1);
		expect(ids()).not.toContain(id);
	});

	it('never auto-dismisses a toast with duration 0, even after pause/resume', () => {
		const id = toasts.info('sticky', { duration: 0 });
		toasts.pause(id);
		toasts.resume(id);
		vi.advanceTimersByTime(60_000);
		expect(ids()).toContain(id);
	});

	it('does not resurrect or throw for a dismissed toast', () => {
		const id = toasts.info('gone', { duration: 3000 });
		toasts.dismiss(id);
		expect(() => {
			toasts.pause(id);
			toasts.resume(id);
		}).not.toThrow();
		vi.advanceTimersByTime(60_000);
		expect(ids()).not.toContain(id);
	});

	it('cancels pending timers on clear', () => {
		toasts.info('a', { duration: 3000 });
		toasts.clear();
		const id = toasts.info('b', { duration: 10_000 });
		vi.advanceTimersByTime(3000);
		expect(ids()).toEqual([id]);
	});
});
