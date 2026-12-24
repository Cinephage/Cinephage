import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AnswerCache } from './answer-cache';

describe('AnswerCache', () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	it('asks once, also for those that come before the answer', async () => {
		const cache = new AnswerCache<number>(1000);
		const ask = vi.fn(async () => 1);
		expect(await Promise.all([cache.get('a', ask), cache.get('a', ask)])).toEqual([1, 1]);
		expect(await cache.get('a', ask)).toBe(1);
		expect(ask).toHaveBeenCalledTimes(1);
	});

	it('asks again when the answer is old', async () => {
		const cache = new AnswerCache<number>(1000);
		const ask = vi.fn(async () => 1);
		await cache.get('a', ask);
		vi.advanceTimersByTime(1000);
		await cache.get('a', ask);
		expect(ask).toHaveBeenCalledTimes(2);
	});

	it('does not keep a failure', async () => {
		const cache = new AnswerCache<number>(1000);
		await expect(cache.get('a', () => Promise.reject(new Error('refused')))).rejects.toThrow(
			'refused'
		);
		expect(await cache.get('a', async () => 2)).toBe(2);
	});

	it('drops the oldest answers first', async () => {
		const cache = new AnswerCache<string>(1000, 2);
		for (const key of ['a', 'b', 'c']) await cache.get(key, async () => key);
		const ask = vi.fn(async () => 'new');
		expect(await cache.get('c', ask)).toBe('c');
		expect(await cache.get('b', ask)).toBe('b');
		expect(await cache.get('a', ask)).toBe('new');
	});
});
