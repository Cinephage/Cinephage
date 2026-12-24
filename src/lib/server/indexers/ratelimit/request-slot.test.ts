import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	getHostRateLimiter,
	getRateLimitRegistry,
	resetHostRateLimiter,
	resetRateLimitRegistry,
	waitForRequestSlot
} from '.';

const URL_A = 'https://tracker.example/api?q=a';

describe('waitForRequestSlot', () => {
	let start: number;
	/** Seconds after the start at which each request got its turn. */
	let turns: number[];

	beforeEach(() => {
		resetRateLimitRegistry();
		resetHostRateLimiter();
		vi.useFakeTimers();
		start = Date.now();
		turns = [];
	});
	afterEach(() => vi.useRealTimers());

	const request = async (indexerId = 'a', url = URL_A, signal?: AbortSignal) => {
		await waitForRequestSlot(indexerId, url, signal);
		turns.push((Date.now() - start) / 1000);
	};

	it('gives requests that wait side by side one turn each', async () => {
		getRateLimitRegistry().register('a', { requests: 1, periodMs: 4000 });
		const all = Promise.all([request(), request(), request()]);
		await vi.advanceTimersByTimeAsync(20_000);
		await all;
		expect(turns).toEqual([0, 4, 8]);
	});

	it('lets as many requests through as the limit says', async () => {
		getRateLimitRegistry().register('a', { requests: 12, periodMs: 60_000, burst: 2 });
		const all = Promise.all(Array.from({ length: 30 }, () => request()));
		await vi.advanceTimersByTimeAsync(180_000);
		await all;
		expect(turns.filter((turn) => turn === 0)).toHaveLength(14);
		expect(turns.filter((turn) => turn === 60)).toHaveLength(14);
		expect(turns.filter((turn) => turn === 120)).toHaveLength(2);
	});

	it('waits for the host when another indexer used it up', async () => {
		getHostRateLimiter().setHostConfig('tracker.example', { requests: 1, periodMs: 3000 });
		const all = Promise.all([request('a'), request('b'), request('c', 'https://other.example/')]);
		await vi.advanceTimersByTimeAsync(10_000);
		await all;
		expect(turns).toEqual([0, 0, 3]);
	});

	it('gives the slot back when the wait is aborted', async () => {
		getRateLimitRegistry().register('a', { requests: 1, periodMs: 4000 });
		await request();
		const controller = new AbortController();
		const aborted = expect(request('a', URL_A, controller.signal)).rejects.toThrow('Aborted');
		controller.abort();
		await aborted;

		const next = request();
		await vi.advanceTimersByTimeAsync(4000);
		await next;
		expect(turns).toEqual([0, 4]);
	});

	it('takes no slot for a request that was aborted before', async () => {
		await expect(request('a', URL_A, AbortSignal.abort())).rejects.toThrow('Aborted');
		expect(getRateLimitRegistry().get('a').getCurrentCount()).toBe(0);
	});
});
