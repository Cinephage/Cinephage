/**
 * A Cloudflare-blocked host whose browser solves keep failing must stop
 * costing a browser launch on every query.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const solverFetch = vi.fn();

vi.mock('#lib/server/captcha/index.js', () => ({
	captchaSolverSettingsService: { isEnabled: () => true },
	getCaptchaSolver: () => ({
		isAvailable: () => true,
		waitUntilReady: async () => true,
		fetch: (...args: unknown[]) => solverFetch(...args)
	})
}));

const { IndexerHttp } = await import('./IndexerHttp');
const { BROWSER_SOLVE_FAILURES_BEFORE_COOLDOWN, clearBrowserSolveCooldowns } =
	await import('./browser-solve-cooldown.js');
const { resetHostRateLimiter, resetRateLimitRegistry } = await import('../ratelimit');

function challengeResponse() {
	return new Response('<html><title>Just a moment...</title></html>', {
		status: 403,
		headers: { server: 'cloudflare' }
	});
}

function failedSolve(url: string) {
	return {
		success: false,
		body: '',
		url,
		status: 0,
		headers: {},
		cookies: [],
		userAgent: '',
		error: 'Browser fetch error',
		timeMs: 10
	};
}

describe('IndexerHttp Cloudflare solve cool-down', () => {
	beforeEach(() => {
		resetRateLimitRegistry();
		resetHostRateLimiter();
		clearBrowserSolveCooldowns();
		solverFetch.mockReset();
	});

	afterEach(() => {
		vi.restoreAllMocks();
		clearBrowserSolveCooldowns();
	});

	it('stops launching the browser for a host after repeated failed solves', async () => {
		const client = new IndexerHttp({
			indexerId: 'cf-indexer',
			indexerName: 'CF Indexer',
			baseUrl: 'https://www.blocked.example',
			rateLimit: { requests: 100, periodMs: 1000, burst: 100 },
			defaultTimeout: 1000
		});
		vi.spyOn(globalThis, 'fetch').mockImplementation(async () => challengeResponse());
		solverFetch.mockImplementation(async (request: { url: string }) => failedSolve(request.url));

		for (let i = 0; i < BROWSER_SOLVE_FAILURES_BEFORE_COOLDOWN; i++) {
			await expect(
				client.get(`https://www.blocked.example/search/?search=q${i}`)
			).rejects.toThrow();
		}
		expect(solverFetch).toHaveBeenCalledTimes(BROWSER_SOLVE_FAILURES_BEFORE_COOLDOWN);

		// Reported as a plain challenge (counted by the indexer health tracker),
		// without another browser launch.
		await expect(client.get('https://www.blocked.example/search/?search=next')).rejects.toThrow(
			'Cloudflare protection detected on www.blocked.example'
		);
		expect(solverFetch).toHaveBeenCalledTimes(BROWSER_SOLVE_FAILURES_BEFORE_COOLDOWN);
	});

	it('keeps solving a host whose solves succeed', async () => {
		const client = new IndexerHttp({
			indexerId: 'cf-indexer-ok',
			indexerName: 'CF Indexer OK',
			baseUrl: 'https://www.solvable.example',
			rateLimit: { requests: 100, periodMs: 1000, burst: 100 },
			defaultTimeout: 1000
		});
		vi.spyOn(globalThis, 'fetch').mockImplementation(async () => challengeResponse());
		solverFetch.mockImplementation(async (request: { url: string }) => ({
			...failedSolve(request.url),
			success: true,
			body: '<html>results</html>',
			status: 200,
			error: undefined
		}));

		for (let i = 0; i < BROWSER_SOLVE_FAILURES_BEFORE_COOLDOWN + 1; i++) {
			const response = await client.get(`https://www.solvable.example/search/?search=q${i}`);
			expect(response.status).toBe(200);
		}
		expect(solverFetch).toHaveBeenCalledTimes(BROWSER_SOLVE_FAILURES_BEFORE_COOLDOWN + 1);
	});
});
