/**
 * CamoufoxSolver Tests
 *
 * Tests for challenge solving logic with mocked browser.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { BrowserContext, Page, Cookie, Response } from 'playwright-core';
import type { ManagedBrowser } from './CamoufoxManager';
import type { ChallengeDetectionResult } from '../types';

// Create mock manager before mocking
const mockManager = {
	createBrowserForDomain: vi.fn(),
	closeBrowser: vi.fn(),
	extractCookies: vi.fn(),
	addCookies: vi.fn()
};

// Mock CamoufoxManager
vi.mock('./CamoufoxManager', () => ({
	getCamoufoxManager: vi.fn(() => mockManager)
}));

// Mock ChallengeDetector
vi.mock('../detection/ChallengeDetector', () => ({
	detectChallengeFromPage: vi.fn()
}));

// Mock logger
const mockLogger = {
	info: vi.fn(),
	debug: vi.fn(),
	warn: vi.fn(),
	error: vi.fn(),
	child: vi.fn().mockReturnThis()
};

vi.mock('#lib/logging/index.js', () => ({
	logger: mockLogger,
	createChildLogger: vi.fn(() => mockLogger)
}));

// Import after mocking
const { planNextAttempt, solveChallenge, testForChallenge, browserFetch } =
	await import('./CamoufoxSolver');
const { detectChallengeFromPage } = await import('../detection/ChallengeDetector');

/**
 * Create a mock Page
 */
function createMockPage(): Page {
	const mockContext = {
		cookies: vi.fn().mockResolvedValue([])
	} as unknown as BrowserContext;

	return {
		goto: vi.fn(),
		title: vi.fn().mockResolvedValue('Normal Page'),
		content: vi.fn().mockResolvedValue('<html></html>'),
		url: vi.fn().mockReturnValue('https://example.com'),
		evaluate: vi.fn().mockResolvedValue('Mozilla/5.0 (Test)'),
		context: vi.fn().mockReturnValue(mockContext),
		route: vi.fn().mockResolvedValue(undefined),
		frames: vi.fn().mockReturnValue([]),
		waitForLoadState: vi.fn().mockResolvedValue(undefined),
		isClosed: vi.fn().mockReturnValue(false),
		$: vi.fn().mockResolvedValue(null)
	} as unknown as Page;
}

/**
 * Create a mock Response
 */
function createMockResponse(status = 200): Response {
	return {
		status: vi.fn().mockReturnValue(status),
		headers: vi.fn().mockReturnValue({})
	} as unknown as Response;
}

/**
 * Create a mock ManagedBrowser
 */
function createMockManagedBrowser(): ManagedBrowser {
	const page = createMockPage();
	return {
		browser: { close: vi.fn() },
		context: page.context(),
		page,
		createdAt: new Date()
	} as unknown as ManagedBrowser;
}

describe('CamoufoxSolver', () => {
	let mockManagedBrowser: ManagedBrowser;

	beforeEach(() => {
		vi.clearAllMocks();

		mockManagedBrowser = createMockManagedBrowser();
		mockManager.createBrowserForDomain.mockResolvedValue(mockManagedBrowser);
		mockManager.closeBrowser.mockResolvedValue(undefined);
		mockManager.extractCookies.mockResolvedValue([]);
		mockManager.addCookies.mockResolvedValue(undefined);

		// Default: no challenge detected
		(detectChallengeFromPage as ReturnType<typeof vi.fn>).mockResolvedValue({
			detected: false,
			type: 'unknown',
			confidence: 0
		} as ChallengeDetectionResult);
	});

	describe('planNextAttempt', () => {
		it('fills a 45s budget with two passive draws and no addon', () => {
			// Two draws fit; a third does not, because the last attempt needs its own
			// launch budget and the passive cap would drop below a useful solve.
			expect(planNextAttempt(45_000, 0)).toEqual({ shadowUnlockAddon: false, waitCapMs: 25_000 });
			expect(planNextAttempt(20_000, 1)).toEqual({ shadowUnlockAddon: false, waitCapMs: 17_000 });
			expect(planNextAttempt(3_500, 2)).toBeNull();
		});

		it('always runs the first attempt, however little budget is left', () => {
			expect(planNextAttempt(1_000, 0)).toEqual({ shadowUnlockAddon: false, waitCapMs: 4_000 });
		});

		it('keeps the addon as the last resort after two lost draws', () => {
			expect(planNextAttempt(60_000, 1)).toEqual({ shadowUnlockAddon: false, waitCapMs: 25_000 });
			expect(planNextAttempt(40_000, 2)).toEqual({ shadowUnlockAddon: true });
			expect(planNextAttempt(40_000, 3)).toBeNull();
		});

		it('refuses a later attempt the clock cannot fund', () => {
			expect(planNextAttempt(6_000, 1)).toBeNull();
		});

		it('does not start the addon when it would be killed mid-navigation', () => {
			// A 45s indexer search that spent two draws ends here: starting the addon
			// with 17s left launches a browser and gets closed inside page.goto.
			expect(planNextAttempt(20_000, 2)).toBeNull();
			expect(planNextAttempt(24_000, 2)).toEqual({ shadowUnlockAddon: true });
		});
	});

	describe('solveChallenge', () => {
		it('should return success when no challenge detected', async () => {
			const mockResponse = createMockResponse(200);
			(mockManagedBrowser.page.goto as ReturnType<typeof vi.fn>).mockResolvedValue(mockResponse);

			const result = await solveChallenge(
				{ url: 'https://example.com' },
				{ headless: true, timeoutSeconds: 60 }
			);

			expect(result.success).toBe(true);
			expect(result.challengeType).toBe('unknown');
			expect(result.error).toBeUndefined();
		});

		it('should extract cookies on success', async () => {
			const testCookies: Cookie[] = [
				{
					name: 'session',
					value: 'abc123',
					domain: 'example.com',
					path: '/',
					expires: -1,
					httpOnly: false,
					secure: false,
					sameSite: 'Lax'
				}
			];

			mockManager.extractCookies.mockResolvedValue(testCookies);

			const mockResponse = createMockResponse(200);
			(mockManagedBrowser.page.goto as ReturnType<typeof vi.fn>).mockResolvedValue(mockResponse);

			const result = await solveChallenge(
				{ url: 'https://example.com' },
				{ headless: true, timeoutSeconds: 60 }
			);

			expect(result.cookies).toEqual(testCookies);
		});

		it('should extract user agent from page', async () => {
			const expectedUA =
				'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:128.0) Gecko/20100101 Firefox/128.0';
			(mockManagedBrowser.page.evaluate as ReturnType<typeof vi.fn>).mockResolvedValue(expectedUA);

			const mockResponse = createMockResponse(200);
			(mockManagedBrowser.page.goto as ReturnType<typeof vi.fn>).mockResolvedValue(mockResponse);

			const result = await solveChallenge(
				{ url: 'https://example.com' },
				{ headless: true, timeoutSeconds: 60 }
			);

			expect(result.userAgent).toBe(expectedUA);
		});

		it('should return error when no response received', async () => {
			(mockManagedBrowser.page.goto as ReturnType<typeof vi.fn>).mockResolvedValue(null);

			const result = await solveChallenge(
				{ url: 'https://example.com' },
				{ headless: true, timeoutSeconds: 60 }
			);

			expect(result.success).toBe(false);
			expect(result.error).toBe('No response received');
		});

		it('should detect Cloudflare challenge and wait for completion', async () => {
			// Setup: challenge detected initially
			(detectChallengeFromPage as ReturnType<typeof vi.fn>).mockResolvedValue({
				detected: true,
				type: 'cloudflare',
				confidence: 0.95
			} as ChallengeDetectionResult);

			// Page starts with challenge title, then clears
			let titleCalls = 0;
			(mockManagedBrowser.page.title as ReturnType<typeof vi.fn>).mockImplementation(() => {
				titleCalls++;
				// First call returns challenge, subsequent calls return normal
				return Promise.resolve(titleCalls === 1 ? 'Just a moment...' : 'Normal Page');
			});

			const mockResponse = createMockResponse(503);
			(mockManagedBrowser.page.goto as ReturnType<typeof vi.fn>).mockResolvedValue(mockResponse);

			// Return cf_clearance cookie after challenge completes
			mockManager.extractCookies.mockResolvedValue([
				{
					name: 'cf_clearance',
					value: 'test123',
					domain: 'example.com',
					path: '/',
					expires: -1,
					httpOnly: true,
					secure: true,
					sameSite: 'None'
				}
			]);

			const result = await solveChallenge(
				{ url: 'https://example.com' },
				{ headless: true, timeoutSeconds: 60 }
			);

			expect(result.success).toBe(true);
			expect(result.challengeType).toBe('cloudflare');
		});

		it('should return error on timeout when challenge not solved', async () => {
			// Setup: challenge detected and never clears
			(detectChallengeFromPage as ReturnType<typeof vi.fn>).mockResolvedValue({
				detected: true,
				type: 'cloudflare',
				confidence: 0.95
			} as ChallengeDetectionResult);

			// Page always shows challenge title
			(mockManagedBrowser.page.title as ReturnType<typeof vi.fn>).mockResolvedValue(
				'Just a moment...'
			);

			// No cf_clearance cookie
			(mockManagedBrowser.page.context().cookies as ReturnType<typeof vi.fn>).mockResolvedValue([]);
			mockManager.extractCookies.mockResolvedValue([]);

			const mockResponse = createMockResponse(503);
			(mockManagedBrowser.page.goto as ReturnType<typeof vi.fn>).mockResolvedValue(mockResponse);

			const result = await solveChallenge(
				{ url: 'https://example.com' },
				{ headless: true, timeoutSeconds: 1 } // Very short timeout
			);

			expect(result.success).toBe(false);
			expect(result.error).toBe('Challenge not solved within timeout');
			expect(result.challengeType).toBe('cloudflare');
		});

		it('should succeed if cf_clearance cookie found even without title change', async () => {
			// Setup: challenge detected
			(detectChallengeFromPage as ReturnType<typeof vi.fn>).mockResolvedValue({
				detected: true,
				type: 'cloudflare',
				confidence: 0.95
			} as ChallengeDetectionResult);

			// Title never leaves the challenge; cf_clearance is the only signal.
			// (Post-timeout last-resort path, so use a short timeout.)
			(mockManagedBrowser.page.title as ReturnType<typeof vi.fn>).mockResolvedValue(
				'Just a moment...'
			);

			// But cf_clearance cookie is present
			const cfCookie = {
				name: 'cf_clearance',
				value: 'test123',
				domain: 'example.com',
				path: '/',
				expires: -1,
				httpOnly: true,
				secure: true,
				sameSite: 'None' as const
			};
			(mockManagedBrowser.page.context().cookies as ReturnType<typeof vi.fn>).mockResolvedValue([
				cfCookie
			]);

			const mockResponse = createMockResponse(503);
			(mockManagedBrowser.page.goto as ReturnType<typeof vi.fn>).mockResolvedValue(mockResponse);

			const result = await solveChallenge(
				{ url: 'https://example.com' },
				{ headless: true, timeoutSeconds: 1 }
			);

			expect(result.success).toBe(true);
		});

		it('should add cookies from request', async () => {
			const requestCookies: Cookie[] = [
				{
					name: 'existing',
					value: 'cookie',
					domain: 'example.com',
					path: '/',
					expires: -1,
					httpOnly: false,
					secure: false,
					sameSite: 'Lax'
				}
			];

			const mockResponse = createMockResponse(200);
			(mockManagedBrowser.page.goto as ReturnType<typeof vi.fn>).mockResolvedValue(mockResponse);

			await solveChallenge(
				{ url: 'https://example.com', cookies: requestCookies },
				{ headless: true, timeoutSeconds: 60 }
			);

			expect(mockManager.addCookies).toHaveBeenCalledWith(
				mockManagedBrowser.context,
				requestCookies
			);
		});

		it('should pass proxy configuration', async () => {
			const mockResponse = createMockResponse(200);
			(mockManagedBrowser.page.goto as ReturnType<typeof vi.fn>).mockResolvedValue(mockResponse);

			await solveChallenge(
				{
					url: 'https://example.com',
					proxy: { url: 'http://proxy:8080', username: 'user', password: 'pass' }
				},
				{ headless: true, timeoutSeconds: 60 }
			);

			expect(mockManager.createBrowserForDomain).toHaveBeenCalledWith(
				'example.com',
				expect.objectContaining({
					proxy: { url: 'http://proxy:8080', username: 'user', password: 'pass' }
				})
			);
		});

		it('should always close browser in finally block', async () => {
			// Even when an error occurs
			(mockManagedBrowser.page.goto as ReturnType<typeof vi.fn>).mockRejectedValue(
				new Error('Navigation failed')
			);

			await solveChallenge({ url: 'https://example.com' }, { headless: true, timeoutSeconds: 60 });

			expect(mockManager.closeBrowser).toHaveBeenCalledWith(mockManagedBrowser);
		});

		it('should return error result on exception', async () => {
			(mockManagedBrowser.page.goto as ReturnType<typeof vi.fn>).mockRejectedValue(
				new Error('Navigation failed')
			);

			const result = await solveChallenge(
				{ url: 'https://example.com' },
				{ headless: true, timeoutSeconds: 60 }
			);

			expect(result.success).toBe(false);
			expect(result.error).toBe('Navigation failed');
		});

		it('should use request timeout when provided', async () => {
			const mockResponse = createMockResponse(200);
			(mockManagedBrowser.page.goto as ReturnType<typeof vi.fn>).mockResolvedValue(mockResponse);

			await solveChallenge(
				{ url: 'https://example.com', timeout: 30 }, // 30 seconds
				{ headless: true, timeoutSeconds: 60 }
			);

			expect(mockManagedBrowser.page.goto).toHaveBeenCalledWith(
				'https://example.com',
				expect.objectContaining({ timeout: expect.any(Number) })
			);

			// The request timeout caps the navigation budget, but the budget is what is
			// left after the attempt's own setup, so it need not be exactly 30000.
			const navigationOptions = (
				mockManagedBrowser.page.goto as unknown as {
					mock: { calls: Array<[string, { timeout: number }]> };
				}
			).mock.calls[0][1];
			expect(navigationOptions.timeout).toBeGreaterThan(29000);
			expect(navigationOptions.timeout).toBeLessThanOrEqual(30000);
		});

		it('should use fallback user agent on evaluate error', async () => {
			(mockManagedBrowser.page.evaluate as ReturnType<typeof vi.fn>).mockRejectedValue(
				new Error('Evaluate failed')
			);

			const mockResponse = createMockResponse(200);
			(mockManagedBrowser.page.goto as ReturnType<typeof vi.fn>).mockResolvedValue(mockResponse);

			const result = await solveChallenge(
				{ url: 'https://example.com' },
				{ headless: true, timeoutSeconds: 60 }
			);

			expect(result.userAgent).toContain('Firefox');
		});
	});

	describe('testForChallenge', () => {
		it('should return hasChallenge false for normal page', async () => {
			(detectChallengeFromPage as ReturnType<typeof vi.fn>).mockResolvedValue({
				detected: false,
				type: 'unknown',
				confidence: 0
			} as ChallengeDetectionResult);

			const mockResponse = createMockResponse(200);
			(mockManagedBrowser.page.goto as ReturnType<typeof vi.fn>).mockResolvedValue(mockResponse);

			const result = await testForChallenge('https://example.com', { headless: true });

			expect(result.hasChallenge).toBe(false);
			expect(result.type).toBe('unknown');
			expect(result.confidence).toBe(0);
		});

		it('should return hasChallenge true for Cloudflare page', async () => {
			(detectChallengeFromPage as ReturnType<typeof vi.fn>).mockResolvedValue({
				detected: true,
				type: 'cloudflare',
				confidence: 0.95
			} as ChallengeDetectionResult);

			const mockResponse = createMockResponse(503);
			(mockManagedBrowser.page.goto as ReturnType<typeof vi.fn>).mockResolvedValue(mockResponse);

			const result = await testForChallenge('https://example.com', { headless: true });

			expect(result.hasChallenge).toBe(true);
			expect(result.type).toBe('cloudflare');
			expect(result.confidence).toBe(0.95);
		});

		it('should return hasChallenge false when no response', async () => {
			(mockManagedBrowser.page.goto as ReturnType<typeof vi.fn>).mockResolvedValue(null);

			const result = await testForChallenge('https://example.com', { headless: true });

			expect(result.hasChallenge).toBe(false);
		});

		it('should return hasChallenge false on navigation error', async () => {
			(mockManagedBrowser.page.goto as ReturnType<typeof vi.fn>).mockRejectedValue(
				new Error('Timeout')
			);

			const result = await testForChallenge('https://example.com', { headless: true });

			expect(result.hasChallenge).toBe(false);
			expect(result.type).toBe('unknown');
		});

		it('should always close browser', async () => {
			(mockManagedBrowser.page.goto as ReturnType<typeof vi.fn>).mockRejectedValue(
				new Error('Error')
			);

			await testForChallenge('https://example.com', { headless: true });

			expect(mockManager.closeBrowser).toHaveBeenCalledWith(mockManagedBrowser);
		});
	});

	describe('browserFetch abort handling', () => {
		describe('of a file the site hands out once the browser is let in', () => {
			const url = 'https://example.com/dl/1.torrent';
			const fetchFile = (binary: boolean) =>
				browserFetch({ url, method: 'GET', binary }, { headless: true, timeoutSeconds: 60 });
			const get = vi.fn();

			beforeEach(() => {
				get.mockReset().mockResolvedValue({
					ok: () => true,
					status: () => 200,
					body: async () => Buffer.from('the file')
				});
				Object.assign(mockManagedBrowser.context, { request: { get } });
				vi.mocked(mockManagedBrowser.page.goto).mockImplementation(async (address) => {
					if (address === url) throw new Error('page.goto: Download is starting');
					return createMockResponse(200);
				});
			});

			it('returns its bytes', async () => {
				expect(await fetchFile(true)).toMatchObject({
					success: true,
					data: Buffer.from('the file')
				});
			});

			it('fails when a page was asked for', async () => {
				expect(await fetchFile(false)).toMatchObject({
					success: false,
					error: expect.stringContaining('Download is starting')
				});
				expect(get).not.toHaveBeenCalled();
			});

			it('fails when the site cannot be opened', async () => {
				vi.mocked(mockManagedBrowser.page.goto).mockRejectedValue(new Error('NS_ERROR_NET_RESET'));

				expect(await fetchFile(true)).toMatchObject({ success: false });
				expect(get).not.toHaveBeenCalled();
			});
		});

		it('should short-circuit and not launch a browser when already aborted', async () => {
			const controller = new AbortController();
			controller.abort();

			const result = await browserFetch(
				{ url: 'https://example.com', signal: controller.signal },
				{ headless: true, timeoutSeconds: 60 }
			);

			expect(result.success).toBe(false);
			expect(result.error).toBe('Aborted before start');
			expect(mockManager.createBrowserForDomain).not.toHaveBeenCalled();
		});

		it('should close the browser when the signal fires mid-flight', async () => {
			let resolveGoto: (value: unknown) => void = () => {};
			(mockManagedBrowser.page.goto as ReturnType<typeof vi.fn>).mockImplementation(
				() =>
					new Promise((res) => {
						resolveGoto = res;
					})
			);

			const controller = new AbortController();
			const fetchPromise = browserFetch(
				{ url: 'https://example.com', signal: controller.signal },
				{ headless: true, timeoutSeconds: 60 }
			);

			// Let createBrowserForDomain resolve and the abort listener attach
			await new Promise((r) => setTimeout(r, 0));
			controller.abort();

			expect(mockManager.closeBrowser).toHaveBeenCalledWith(mockManagedBrowser);

			// Unblock navigation so the function can settle
			resolveGoto(createMockResponse(200));
			await fetchPromise;
		});

		it('should block image/media/font resource types via route interception', async () => {
			const mockResponse = createMockResponse(200);
			(mockManagedBrowser.page.goto as ReturnType<typeof vi.fn>).mockResolvedValue(mockResponse);

			const routeMock = mockManagedBrowser.page.route as ReturnType<typeof vi.fn>;

			await browserFetch(
				{ url: 'https://example.com' },
				{ headless: true, timeoutSeconds: 60, blockMedia: true }
			);

			expect(routeMock).toHaveBeenCalled();
			const handler = routeMock.mock.calls[0][1] as (
				route: { abort: ReturnType<typeof vi.fn>; continue: ReturnType<typeof vi.fn> },
				req: { resourceType: () => string; url: () => string; method: () => string }
			) => Promise<void>;

			const abortRoute = { abort: vi.fn().mockResolvedValue(undefined), continue: vi.fn() };
			await handler(abortRoute, {
				resourceType: () => 'image',
				url: () => 'https://example.com/a.png',
				method: () => 'GET'
			});
			expect(abortRoute.abort).toHaveBeenCalled();
			expect(abortRoute.continue).not.toHaveBeenCalled();

			const continueRoute = {
				abort: vi.fn(),
				continue: vi.fn().mockResolvedValue(undefined)
			};
			await handler(continueRoute, {
				resourceType: () => 'document',
				url: () => 'https://example.com/',
				method: () => 'GET'
			});
			expect(continueRoute.continue).toHaveBeenCalled();
			expect(continueRoute.abort).not.toHaveBeenCalled();
		});
	});

	describe('browserFetch site-root warmup', () => {
		it('warms up on the origin root before fetching a deep link', async () => {
			const gotoMock = mockManagedBrowser.page.goto as ReturnType<typeof vi.fn>;
			gotoMock.mockResolvedValue(createMockResponse(200));

			const result = await browserFetch(
				{ url: 'https://example.com/search/Avatar/1/' },
				{ headless: true, timeoutSeconds: 60 }
			);

			const navigatedUrls = gotoMock.mock.calls.map((c) => c[0]);
			expect(navigatedUrls).toContain('https://example.com/');
			expect(navigatedUrls).toContain('https://example.com/search/Avatar/1/');
			// Root must be visited before the deep link
			expect(navigatedUrls.indexOf('https://example.com/')).toBeLessThan(
				navigatedUrls.indexOf('https://example.com/search/Avatar/1/')
			);
			expect(result.success).toBe(true);
		});

		it('does not warm up when fetching the site root itself', async () => {
			const gotoMock = mockManagedBrowser.page.goto as ReturnType<typeof vi.fn>;
			gotoMock.mockResolvedValue(createMockResponse(200));

			await browserFetch({ url: 'https://example.com/' }, { headless: true, timeoutSeconds: 60 });

			const navigatedUrls = gotoMock.mock.calls.map((c) => c[0]);
			expect(navigatedUrls).toEqual(['https://example.com/']);
		});
	});

	describe('fetch budget', () => {
		it('leaves a fetch window when the site-root warm-up never clears', async () => {
			// The warm-up waits for the root challenge before the real URL is fetched.
			// When a draw loses, that wait used to eat the whole budget: a 30s details
			// fetch was measured with 4.5s left for page.goto (#663).
			vi.useFakeTimers();
			try {
				(detectChallengeFromPage as ReturnType<typeof vi.fn>).mockResolvedValue({
					detected: true,
					type: 'cloudflare',
					confidence: 0.95
				} as ChallengeDetectionResult);
				(mockManagedBrowser.page.title as ReturnType<typeof vi.fn>).mockResolvedValue(
					'Just a moment...'
				);
				(mockManagedBrowser.page.context().cookies as ReturnType<typeof vi.fn>).mockResolvedValue(
					[]
				);
				mockManager.extractCookies.mockResolvedValue([]);
				const gotoMock = mockManagedBrowser.page.goto as ReturnType<typeof vi.fn>;
				gotoMock.mockResolvedValue(createMockResponse(200));

				const promise = browserFetch(
					{ url: 'https://example.com/topic/1' },
					{ headless: true, timeoutSeconds: 30 }
				);
				const drive = async () => {
					for (let i = 0; i < 80; i++) {
						await vi.advanceTimersByTimeAsync(500);
					}
					return promise;
				};
				const result = await drive();

				// The warm-up is the first goto; the fetch of the real URL is the second.
				expect(gotoMock.mock.calls.length).toBeGreaterThanOrEqual(2);
				expect(gotoMock.mock.calls[1][1].timeout).toBeGreaterThanOrEqual(10_000);
				expect(result.success).toBe(false);
			} finally {
				vi.useRealTimers();
			}
		});

		it('does not charge browser acquisition to the fetch budget', async () => {
			// A fetch queues behind other browser work and a cold launch takes seconds;
			// charging that to the caller's timeout is what left a 30s details-page
			// fetch with 6s to navigate, dying inside page.goto (#663). The 30s budget
			// belongs to the fetch, so a 20s queue leaves all 30s for navigation.
			vi.useFakeTimers();
			try {
				mockManager.createBrowserForDomain.mockImplementation(
					() =>
						new Promise((resolve) => {
							setTimeout(() => resolve(mockManagedBrowser), 20_000);
						})
				);
				const gotoMock = mockManagedBrowser.page.goto as ReturnType<typeof vi.fn>;
				gotoMock.mockResolvedValue(createMockResponse(200));

				const promise = browserFetch(
					{ url: 'https://example.com/' },
					{ headless: true, timeoutSeconds: 30 }
				);
				const drive = async () => {
					for (let i = 0; i < 80; i++) {
						await vi.advanceTimersByTimeAsync(500);
					}
					return promise;
				};
				await drive();

				expect(gotoMock).toHaveBeenCalled();
				expect(gotoMock.mock.calls[0][1]).toMatchObject({ timeout: 30_000 });
			} finally {
				vi.useRealTimers();
			}
		});
	});

	describe('two-phase interactive fallback', () => {
		it('first attempt launches without the shadow-unlock addon', async () => {
			const gotoMock = mockManagedBrowser.page.goto as ReturnType<typeof vi.fn>;
			gotoMock.mockResolvedValue(createMockResponse(200));

			await solveChallenge({ url: 'https://example.com' }, { headless: true, timeoutSeconds: 60 });

			expect(mockManager.createBrowserForDomain).toHaveBeenCalledTimes(1);
			expect(mockManager.createBrowserForDomain.mock.calls[0][1]).toMatchObject({
				shadowUnlockAddon: false
			});
		});

		it('browserFetch first attempt launches without the shadow-unlock addon', async () => {
			const gotoMock = mockManagedBrowser.page.goto as ReturnType<typeof vi.fn>;
			gotoMock.mockResolvedValue(createMockResponse(200));

			await browserFetch(
				{ url: 'https://example.com/search/Avatar/1/' },
				{ headless: true, timeoutSeconds: 60 }
			);

			expect(mockManager.createBrowserForDomain).toHaveBeenCalledTimes(1);
			expect(mockManager.createBrowserForDomain.mock.calls[0][1]).toMatchObject({
				shadowUnlockAddon: false
			});
		});

		it('re-rolls a lost passive draw, then falls back to the addon', async () => {
			vi.useFakeTimers();
			try {
				(detectChallengeFromPage as ReturnType<typeof vi.fn>).mockResolvedValue({
					detected: true,
					type: 'cloudflare',
					confidence: 0.95
				} as ChallengeDetectionResult);
				(mockManagedBrowser.page.title as ReturnType<typeof vi.fn>).mockResolvedValue(
					'Just a moment...'
				);
				(mockManagedBrowser.page.context().cookies as ReturnType<typeof vi.fn>).mockResolvedValue(
					[]
				);
				mockManager.extractCookies.mockResolvedValue([]);
				const gotoMock = mockManagedBrowser.page.goto as ReturnType<typeof vi.fn>;
				gotoMock.mockResolvedValue(createMockResponse(503));

				const promise = solveChallenge(
					{ url: 'https://example.com' },
					{ headless: true, timeoutSeconds: 90 }
				);
				const drive = async () => {
					for (let i = 0; i < 200; i++) {
						await vi.advanceTimersByTimeAsync(500);
					}
					return promise;
				};
				const result = await drive();

				expect(mockManager.createBrowserForDomain).toHaveBeenCalledTimes(3);
				expect(mockManager.createBrowserForDomain.mock.calls[0][1]).toMatchObject({
					shadowUnlockAddon: false
				});
				expect(mockManager.createBrowserForDomain.mock.calls[1][1]).toMatchObject({
					shadowUnlockAddon: false
				});
				expect(mockManager.createBrowserForDomain.mock.calls[2][1]).toMatchObject({
					shadowUnlockAddon: true
				});
				expect(result.success).toBe(false);
			} finally {
				vi.useRealTimers();
			}
		});

		it('does not retry when the passive attempt succeeds', async () => {
			const gotoMock = mockManagedBrowser.page.goto as ReturnType<typeof vi.fn>;
			gotoMock.mockResolvedValue(createMockResponse(200));

			await solveChallenge({ url: 'https://example.com' }, { headless: true, timeoutSeconds: 60 });

			expect(mockManager.createBrowserForDomain).toHaveBeenCalledTimes(1);
		});

		it('does not retry when budget is exhausted', async () => {
			vi.useFakeTimers();
			try {
				(detectChallengeFromPage as ReturnType<typeof vi.fn>).mockResolvedValue({
					detected: true,
					type: 'cloudflare',
					confidence: 0.95
				} as ChallengeDetectionResult);
				(mockManagedBrowser.page.title as ReturnType<typeof vi.fn>).mockResolvedValue(
					'Just a moment...'
				);
				(mockManagedBrowser.page.context().cookies as ReturnType<typeof vi.fn>).mockResolvedValue(
					[]
				);
				mockManager.extractCookies.mockResolvedValue([]);
				const gotoMock = mockManagedBrowser.page.goto as ReturnType<typeof vi.fn>;
				gotoMock.mockResolvedValue(createMockResponse(503));

				const promise = solveChallenge(
					{ url: 'https://example.com' },
					{ headless: true, timeoutSeconds: 2 }
				);
				const drive = async () => {
					for (let i = 0; i < 40; i++) {
						await vi.advanceTimersByTimeAsync(500);
					}
					return promise;
				};
				await drive();

				expect(mockManager.createBrowserForDomain).toHaveBeenCalledTimes(1);
			} finally {
				vi.useRealTimers();
			}
		});
	});
});
