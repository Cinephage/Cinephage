import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IndexerHttp } from './IndexerHttp';
import { clearSolvedSessions, rememberSolvedUserAgent } from './browser-session.js';
import {
	getRateLimitRegistry,
	getHostRateLimiter,
	resetHostRateLimiter,
	resetRateLimitRegistry
} from '../ratelimit';

const SOLVED_USER_AGENT =
	'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:156.0) Gecko/20100101 Firefox/156.0';

describe('IndexerHttp', () => {
	beforeEach(() => {
		resetRateLimitRegistry();
		resetHostRateLimiter();
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it('aborts while waiting for rate limits before issuing the request', async () => {
		const client = new IndexerHttp({
			indexerId: 'test-indexer',
			indexerName: 'Test Indexer',
			baseUrl: 'https://example.com',
			rateLimit: { requests: 1, periodMs: 1000, burst: 0 },
			defaultTimeout: 1000
		});

		const limiter = getRateLimitRegistry().get('test-indexer');
		limiter.recordRequest();

		getHostRateLimiter().setHostConfig('example.com', {
			requests: 100,
			periodMs: 1000,
			burst: 0
		});

		const fetchSpy = vi.spyOn(globalThis, 'fetch');
		const controller = new AbortController();

		const requestPromise = client.get('https://example.com/stream', {
			signal: controller.signal
		});
		const rejection = expect(requestPromise).rejects.toThrow('Aborted');

		controller.abort();
		await vi.runAllTimersAsync();

		await rejection;
		expect(fetchSpy).not.toHaveBeenCalled();
	});

	it('counts every attempt once, and spaces them as configured', async () => {
		const client = new IndexerHttp({
			indexerId: 'counted',
			indexerName: 'Counted',
			baseUrl: 'https://counted.example',
			rateLimit: { requests: 1, periodMs: 4000 },
			retry: { maxRetries: 1, initialDelayMs: 100 }
		});
		const start = Date.now();
		const sentAt: number[] = [];
		const answers = [200, 503, 200];
		const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
			sentAt.push(Date.now() - start);
			return new Response('ok', { status: answers.shift() });
		});

		const requests = Promise.all([
			client.get('https://counted.example/1'),
			client.get('https://counted.example/2')
		]);
		await vi.advanceTimersByTimeAsync(20_000);
		await requests;

		// The second request fails once: its retry waits for a turn as well.
		expect(sentAt).toEqual([0, 4000, 8000]);
		fetchSpy.mockRestore();
	});

	it('presents the User-Agent a browser solve used for that host', async () => {
		clearSolvedSessions();
		rememberSolvedUserAgent('solved.example', SOLVED_USER_AGENT);

		const client = new IndexerHttp({
			indexerId: 'ua-indexer',
			indexerName: 'UA Indexer',
			baseUrl: 'https://solved.example',
			rateLimit: { requests: 100, periodMs: 1000, burst: 100 },
			defaultTimeout: 1000
		});

		const fetchSpy = vi
			.spyOn(globalThis, 'fetch')
			.mockResolvedValue(new Response('ok', { status: 200 }));

		await client.get('https://solved.example/forum/tracker.php');

		const headers = fetchSpy.mock.calls[0][1]?.headers as Record<string, string>;
		expect(headers['User-Agent']).toBe(SOLVED_USER_AGENT);

		clearSolvedSessions();
		fetchSpy.mockRestore();
	});

	it('fails at once on a long Retry-After when retries are off', async () => {
		const client = new IndexerHttp({
			indexerId: 'no-retry-indexer',
			indexerName: 'No Retry Indexer',
			baseUrl: 'https://busy.example',
			rateLimit: { requests: 100, periodMs: 1000, burst: 100 }
		});
		const fetchSpy = vi
			.spyOn(globalThis, 'fetch')
			.mockImplementation(
				async () => new Response('busy', { status: 503, headers: { 'Retry-After': '30' } })
			);
		const start = Date.now();

		// The timers are fake and not advanced, so any waiting would hang here.
		await expect(client.get('https://busy.example/api', { retry: false })).rejects.toThrow('503');

		expect(Date.now() - start).toBe(0);
		expect(fetchSpy).toHaveBeenCalledTimes(1);
		fetchSpy.mockRestore();
	});
});
