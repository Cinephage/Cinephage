/**
 * Unified HTTP Service for Indexers
 *
 * Single HTTP layer with:
 * - Automatic retry with exponential backoff
 * - Rate limiting (per-indexer and per-host)
 * - Cloudflare challenge solving (transparent, automatic)
 * - Cookie management
 * - Request/response logging
 *
 * This replaces the inconsistent mix of raw fetch() calls
 * throughout the codebase with a single, reliable HTTP layer.
 */

import { INDEXER_USER_AGENT } from './userAgent.js';
import { createChildLogger } from '#lib/logging/index.js';
import { isCloudflareProtected, CloudflareProtectedError } from './CloudflareDetection';
import { getSolvedUserAgent, hostOf, rememberSolvedUserAgent } from './browser-session.js';
import {
	browserSolveCooldownUntil,
	recordBrowserSolveFailure,
	recordBrowserSolveSuccess
} from './browser-solve-cooldown.js';
import {
	RetryPolicy,
	isRetryableStatusCode,
	isRetryableNetworkError,
	parseRetryAfter,
	type RetryConfig
} from './RetryPolicy';
import {
	claimDailyUsage,
	DailyLimitReachedError,
	getRateLimitRegistry,
	waitForRequestSlot
} from '../ratelimit';
import type { RateLimitConfig } from '../ratelimit/types';
import { captchaSolverSettingsService, getCaptchaSolver } from '#lib/server/captcha/index.js';
import { CloudflareBypassError } from '#lib/errors/index.js';
import { CookieStore } from '../auth/CookieStore';
import { decodeBuffer } from './EncodingUtils';

/** HTTP request options */
export interface HttpRequestOptions {
	/** HTTP method (default: GET) */
	method?: 'GET' | 'POST';
	/** Request headers */
	headers?: Record<string, string>;
	/** Request body (for POST) */
	body?: string | URLSearchParams;
	/** Follow redirects (default: true) */
	followRedirects?: boolean;
	/** Request timeout in ms (default: 30000) */
	timeout?: number;
	/** Optional abort signal */
	signal?: AbortSignal;
	/** Skip rate limiting for this request */
	skipRateLimiting?: boolean;
	/** Retry transient failures, waiting as long as Retry-After asks (default: true) */
	retry?: boolean;
}

/** Internal request options with defaults applied */
interface ResolvedHttpOptions {
	method: 'GET' | 'POST';
	headers: Record<string, string>;
	body?: string | URLSearchParams;
	followRedirects: boolean;
	timeout: number;
	signal?: AbortSignal;
	skipRateLimiting: boolean;
	retry: boolean;
}

/** HTTP response */
export interface HttpResponse {
	/** Response body as text */
	body: string;
	/** HTTP status code */
	status: number;
	/** Response headers */
	headers: Headers;
	/** Final URL after redirects */
	url: string;
}

/** Indexer HTTP client configuration */
export interface IndexerHttpConfig {
	/** Indexer ID for logging/tracking */
	indexerId: string;
	/** Indexer name for logging */
	indexerName: string;
	/** Base URL */
	baseUrl: string;
	/** Alternate/fallback URLs */
	alternateUrls?: string[];
	/** Default User-Agent */
	userAgent?: string;
	/** Rate limit for `indexerId`, unless one is registered for it already */
	rateLimit?: RateLimitConfig;
	/** Most requests a day; no limit when empty */
	dailyRequestLimit?: number | null;
	/** Retry configuration */
	retry?: RetryConfig;
	/** Default request timeout in ms */
	defaultTimeout?: number;
	/** Response encoding (default: UTF-8) */
	encoding?: string;
}

/** Errors that another address of the same indexer cannot change. */
function isFinal(error: unknown): boolean {
	return (
		error instanceof DailyLimitReachedError ||
		(error instanceof Error && error.message === 'Aborted')
	);
}

/** Cookie jar per indexer */
const cookieJars = new Map<string, Map<string, string>>();

/**
 * Unified HTTP client for indexer requests.
 *
 * Features:
 * - Automatic Cloudflare solving (transparent to caller)
 * - Rate limiting with per-host tracking
 * - Retry with exponential backoff
 * - Cookie persistence per indexer
 * - Failover to alternate URLs
 */
export class IndexerHttp {
	private readonly config: Required<Omit<IndexerHttpConfig, 'rateLimit'>>;
	private readonly retryPolicy: RetryPolicy;
	private readonly log: ReturnType<typeof createChildLogger>;
	private readonly allUrls: string[];

	constructor(config: IndexerHttpConfig) {
		this.config = {
			indexerId: config.indexerId,
			indexerName: config.indexerName,
			baseUrl: config.baseUrl.replace(/\/$/, ''),
			alternateUrls: config.alternateUrls?.map((u) => u.replace(/\/$/, '')) ?? [],
			userAgent: config.userAgent ?? INDEXER_USER_AGENT,
			dailyRequestLimit: config.dailyRequestLimit ?? null,
			retry: config.retry ?? { maxRetries: 2, initialDelayMs: 1000 },
			defaultTimeout: config.defaultTimeout ?? 30000,
			encoding: config.encoding ?? 'UTF-8'
		};

		this.log = createChildLogger({
			module: 'IndexerHttp',
			indexer: config.indexerName,
			indexerId: config.indexerId
		});

		if (config.rateLimit && !getRateLimitRegistry().has(config.indexerId)) {
			getRateLimitRegistry().register(config.indexerId, config.rateLimit);
		}

		this.retryPolicy = new RetryPolicy(this.config.retry);

		// Build URL list for failover
		this.allUrls = [this.config.baseUrl, ...this.config.alternateUrls];

		// Initialize cookie jar for this indexer
		if (!cookieJars.has(config.indexerId)) {
			cookieJars.set(config.indexerId, new Map());
		}
	}

	/**
	 * Make a GET request.
	 */
	async get(
		url: string,
		options: Omit<HttpRequestOptions, 'method' | 'body'> = {}
	): Promise<HttpResponse> {
		return this.request(url, { ...options, method: 'GET' });
	}

	/**
	 * Make a POST request.
	 */
	async post(
		url: string,
		body: string | URLSearchParams,
		options: Omit<HttpRequestOptions, 'method' | 'body'> = {}
	): Promise<HttpResponse> {
		return this.request(url, { ...options, method: 'POST', body });
	}

	/**
	 * Make an HTTP request with full options.
	 */
	async request(url: string, options: HttpRequestOptions = {}): Promise<HttpResponse> {
		const {
			method = 'GET',
			headers = {},
			body,
			followRedirects = true,
			timeout = this.config.defaultTimeout,
			signal,
			skipRateLimiting = false,
			retry = true
		} = options;

		// Try request with failover
		return this.requestWithFailover(url, {
			method,
			headers,
			body,
			followRedirects,
			timeout,
			signal,
			skipRateLimiting,
			retry
		});
	}

	/**
	 * Execute request with failover to alternate URLs.
	 */
	private async requestWithFailover(
		url: string,
		options: ResolvedHttpOptions
	): Promise<HttpResponse> {
		const errors: string[] = [];
		let retryAfterMs: number | undefined;

		// Try primary URL first
		try {
			return await this.executeSingleRequest(url, options);
		} catch (error) {
			if (isFinal(error)) throw error;

			const message = error instanceof Error ? error.message : String(error);
			errors.push(`${url}: ${message}`);
			retryAfterMs = getRetryAfterMs(error);
			this.log.debug({ url, error: message }, 'Primary URL failed');
		}

		// Try alternate URLs
		for (const altBaseUrl of this.config.alternateUrls) {
			const altUrl = this.replaceBaseUrl(url, this.config.baseUrl, altBaseUrl);

			try {
				this.log.debug({ altUrl }, 'Trying alternate URL');
				await this.delay(500); // Small delay before failover

				const response = await this.executeSingleRequest(altUrl, options);
				this.log.info({ altUrl }, 'Alternate URL succeeded');
				return response;
			} catch (error) {
				if (isFinal(error)) throw error;

				const message = error instanceof Error ? error.message : String(error);
				errors.push(`${altUrl}: ${message}`);
				retryAfterMs ??= getRetryAfterMs(error);
				this.log.debug({ altUrl, error: message }, 'Alternate URL failed');
			}
		}

		throw new RequestFailedError(`All URLs failed: ${errors.join('; ')}`, retryAfterMs);
	}

	/**
	 * Execute a single request with retry logic.
	 */
	private async executeSingleRequest(
		url: string,
		options: ResolvedHttpOptions
	): Promise<HttpResponse> {
		// Build request headers
		const requestHeaders = this.buildRequestHeaders(url, options.headers);

		const attempt = async () => {
			// Every attempt reaches the site, so every attempt takes a slot.
			if (!options.skipRateLimiting) {
				const giveBack = claimDailyUsage(
					this.config.indexerId,
					'requests',
					this.config.dailyRequestLimit
				);
				try {
					await waitForRequestSlot(this.config.indexerId, url, options.signal);
				} catch (error) {
					giveBack();
					throw error;
				}
			}
			return this.doFetch(url, options, requestHeaders);
		};
		if (!options.retry) {
			return attempt();
		}

		// Try with retry policy
		const { result } = await this.retryPolicy.execute(attempt, (error) => this.shouldRetry(error));
		return result;
	}

	/**
	 * Perform the actual fetch.
	 */
	private async doFetch(
		url: string,
		options: ResolvedHttpOptions,
		headers: Record<string, string>,
		skipCaptchaSolver = false
	): Promise<HttpResponse> {
		if (options.signal?.aborted) {
			throw new Error('Aborted');
		}

		const controller = new AbortController();
		const timeoutId = setTimeout(() => controller.abort(), options.timeout);
		const abortListener = () => controller.abort();
		options.signal?.addEventListener('abort', abortListener, { once: true });

		let captchaSolverAvailable = false;

		try {
			const response = await fetch(url, {
				method: options.method,
				headers,
				body: options.body?.toString(),
				redirect: options.followRedirects ? 'follow' : 'manual',
				signal: controller.signal
			});

			// Get raw buffer and decode with proper encoding
			const arrayBuffer = await response.arrayBuffer();
			const buffer = Buffer.from(arrayBuffer);
			const { text: body } = decodeBuffer(buffer, this.config.encoding);

			// Check for Cloudflare challenge
			if (isCloudflareProtected(response.status, response.headers, body)) {
				const host = new URL(url).hostname;

				// Try browser fetch if available (bypasses TLS fingerprinting)
				if (!skipCaptchaSolver) {
					const captchaSolver = getCaptchaSolver();
					const captchaEnabled = captchaSolverSettingsService.isEnabled();

					if (!captchaEnabled) {
						this.log.info({ url, host }, 'Cloudflare detected, captcha solver disabled');
						throw new CloudflareProtectedError(host, response.status);
					}

					// A host whose solves keep failing does not get another browser
					// until its cool-down ends: report the challenge at once, so the
					// indexer health tracker backs the indexer off too.
					const cooldownUntil = browserSolveCooldownUntil(host);
					if (cooldownUntil !== undefined) {
						this.log.debug(
							{ url, host, cooldownUntil: new Date(cooldownUntil).toISOString() },
							'Cloudflare detected, browser solves for this host are cooling down'
						);
						throw new CloudflareProtectedError(host, response.status);
					}

					// A restart leaves the availability probe running for a couple of
					// seconds; wait for it rather than reporting "no solver" to a
					// challenge that arrived first.
					captchaSolverAvailable =
						captchaSolver.isAvailable() || (await captchaSolver.waitUntilReady());
					if (captchaSolverAvailable) {
						this.log.info({ url, host }, 'Cloudflare detected, fetching through browser');
						const solveStartedAt = Date.now();

						// Fetch directly through the browser - this bypasses JA3/TLS fingerprinting
						// that prevents Node.js fetch from working even with valid cookies
						const fetchResult = await captchaSolver.fetch({
							url,
							method: options.method,
							body: options.body?.toString(),
							timeout: Math.max(options.timeout / 1000, 60),
							signal: options.signal,
							// Inject stored session cookies so the browser request is
							// authenticated (e.g. tracker auth cookies from AuthManager).
							cookies: CookieStore.toPlaywrightCookies(
								Object.fromEntries(this.getCookieJar()),
								host
							)
						});

						if (fetchResult.success) {
							recordBrowserSolveSuccess(host);
							this.log.info(
								{
									host,
									status: fetchResult.status,
									bodyLength: fetchResult.body.length,
									timeMs: fetchResult.timeMs
								},
								'Browser fetch succeeded'
							);

							// Keep what the solve actually earned: its cookies (a fresh
							// clearance is minted for this path) and the UA it used.
							// Without this the next request starts from the challenge
							// again and pays for another browser launch.
							rememberSolvedUserAgent(host, fetchResult.userAgent);
							const solvedCookies = fetchResult.cookies ?? [];
							for (const cookie of solvedCookies) {
								if (cookie?.name) this.setCookie(cookie.name, cookie.value ?? '');
							}
							if (solvedCookies.length > 0) {
								this.log.debug(
									{ host, cookieNames: solvedCookies.map((cookie) => cookie.name) },
									'Stored cookies from browser solve'
								);
							}

							const responseHeaders = new Headers();
							if (fetchResult.headers) {
								for (const [key, value] of Object.entries(fetchResult.headers)) {
									if (value !== undefined) {
										responseHeaders.set(key, value);
									}
								}
							}

							// Return the browser-fetched response
							return {
								body: fetchResult.body,
								status: fetchResult.status,
								headers: responseHeaders,
								url: fetchResult.url
							};
						}

						// Browser fetch failed. A solve cut off by the search timeout
						// counts against the host as well (see browser-solve-cooldown).
						const counted = recordBrowserSolveFailure(host, solveStartedAt);
						const cooldownStarted = browserSolveCooldownUntil(host);
						if (counted && cooldownStarted !== undefined) {
							this.log.warn(
								{ host, cooldownUntil: new Date(cooldownStarted).toISOString() },
								'Browser solves keep failing for this host; pausing them'
							);
						}

						if (options.signal?.aborted) {
							// The caller's abort (early-exit sibling or search
							// timeout) closed the browser mid-solve. Classify as a
							// clean cancellation so it is neither retried, recorded
							// as a bypass failure, nor logged as a warning.
							this.log.debug({ host, error: fetchResult.error }, 'Browser fetch cancelled');
							throw new Error('Aborted');
						}

						this.log.warn(
							{
								host,
								error: fetchResult.error
							},
							'Browser fetch failed'
						);

						throw new CloudflareBypassError(
							host,
							fetchResult.error ?? 'Browser fetch failed',
							'cloudflare'
						);
					}
				}

				// Captcha solver not available or already tried, throw original error.
				// Log why: an unsolved challenge used to surface as a bare
				// "Cloudflare protection detected" with nothing to diagnose.
				this.log.warn(
					{ host, skipCaptchaSolver, solverAvailable: captchaSolverAvailable },
					'Cloudflare challenge left unsolved'
				);
				throw new CloudflareProtectedError(host, response.status);
			}

			// Check for HTTP errors
			if (!response.ok) {
				throw new HttpError(response.status, response.statusText, response.headers);
			}

			return {
				body,
				status: response.status,
				headers: response.headers,
				url: response.url
			};
		} finally {
			clearTimeout(timeoutId);
			options.signal?.removeEventListener('abort', abortListener);
		}
	}

	/**
	 * Build request headers including cookies and User-Agent.
	 */
	private buildRequestHeaders(
		url: string,
		additionalHeaders: Record<string, string>
	): Record<string, string> {
		const headers: Record<string, string> = {};

		// A solve leaves behind both cookies and the User-Agent that passed the
		// challenge. Presenting the cookies under a different UA is how the solve
		// gets spent and then thrown away, so the memo wins over the shared
		// constant for any host we have solved.
		const solvedHost = hostOf(url);
		const solvedUserAgent = solvedHost ? getSolvedUserAgent(solvedHost) : undefined;
		headers['User-Agent'] = solvedUserAgent ?? this.config.userAgent;

		// Build cookie header from indexer cookies
		const cookies: string[] = [];
		const cookieJar = this.getCookieJar();
		for (const [name, value] of cookieJar) {
			cookies.push(`${name}=${value}`);
		}

		if (cookies.length > 0) {
			headers['Cookie'] = cookies.join('; ');
		}

		// Add additional headers
		for (const [key, value] of Object.entries(additionalHeaders)) {
			const lowerKey = key.toLowerCase();
			if (lowerKey === 'cookie') {
				// Merge with existing cookies
				headers['Cookie'] = headers['Cookie'] ? `${headers['Cookie']}; ${value}` : value;
			} else {
				headers[key] = value;
			}
		}

		return headers;
	}

	/**
	 * Determine if an error should be retried.
	 */
	private shouldRetry(error: unknown): {
		shouldRetry: boolean;
		suggestedDelayMs?: number;
		reason: string;
	} {
		// A managed challenge does not clear in three seconds. Retrying it two
		// more times only multiplies the requests that triggered the block, and
		// when the captcha solver is enabled each retry can launch another
		// browser. Let the caller decide when to come back.
		if (error instanceof CloudflareProtectedError) {
			return {
				shouldRetry: false,
				reason: 'Cloudflare challenge (retrying would deepen the block)'
			};
		}

		// Don't retry CloudflareBypassError - captcha solver already tried
		if (error instanceof CloudflareBypassError) {
			return {
				shouldRetry: false,
				reason: 'Cloudflare bypass already attempted'
			};
		}

		// Retry on network errors
		if (error instanceof Error && error.message === 'Aborted') {
			return {
				shouldRetry: false,
				reason: 'Request aborted'
			};
		}

		if (isRetryableNetworkError(error)) {
			return { shouldRetry: true, reason: 'Network error' };
		}

		// Retry on certain HTTP errors
		if (error instanceof HttpError) {
			if (isRetryableStatusCode(error.status)) {
				return {
					shouldRetry: true,
					suggestedDelayMs: parseRetryAfter(error.headers),
					reason: `HTTP ${error.status}`
				};
			}
		}

		return { shouldRetry: false, reason: 'Non-retryable error' };
	}

	/**
	 * Get the cookie jar for this indexer.
	 */
	private getCookieJar(): Map<string, string> {
		return cookieJars.get(this.config.indexerId)!;
	}

	/**
	 * Set a cookie in the indexer's cookie jar.
	 */
	setCookie(name: string, value: string): void {
		this.getCookieJar().set(name, value);
	}

	/**
	 * Set multiple cookies.
	 */
	setCookies(cookies: Record<string, string>): void {
		const jar = this.getCookieJar();
		for (const [name, value] of Object.entries(cookies)) {
			jar.set(name, value);
		}
	}

	/**
	 * Get a cookie from the jar.
	 */
	getCookie(name: string): string | undefined {
		return this.getCookieJar().get(name);
	}

	/**
	 * Get all cookies as a header string.
	 */
	getCookieHeader(): string {
		const jar = this.getCookieJar();
		return Array.from(jar.entries())
			.map(([name, value]) => `${name}=${value}`)
			.join('; ');
	}

	/**
	 * Clear all cookies for this indexer.
	 */
	clearCookies(): void {
		this.getCookieJar().clear();
	}

	/**
	 * Remove this indexer's cookie jar from the global map.
	 * Call this when an indexer is deleted to prevent memory leaks.
	 */
	destroy(): void {
		cookieJars.delete(this.config.indexerId);
	}

	/**
	 * Parse Set-Cookie headers and store cookies.
	 */
	parseAndStoreCookies(headers: Headers): void {
		const setCookies = headers.getSetCookie?.() ?? [];
		for (const setCookie of setCookies) {
			const match = setCookie.match(/^([^=]+)=([^;]*)/);
			if (match) {
				this.setCookie(match[1], match[2]);
			}
		}
	}

	/**
	 * Replace base URL for failover.
	 */
	private replaceBaseUrl(url: string, oldBase: string, newBase: string): string {
		return url.replace(oldBase, newBase);
	}

	/**
	 * Utility delay.
	 */
	private delay(ms: number): Promise<void> {
		return new Promise((resolve) => setTimeout(resolve, ms));
	}
}

/**
 * Error thrown for HTTP failures.
 */
export class HttpError extends Error {
	constructor(
		public readonly status: number,
		public readonly statusText: string,
		public readonly headers: Headers
	) {
		super(`HTTP ${status}: ${statusText}`);
		this.name = 'HttpError';
	}
}

/** A failed request, with the wait the server asked for in its 429, if it did. */
export class RequestFailedError extends Error {
	constructor(
		message: string,
		public readonly retryAfterMs?: number
	) {
		super(message);
		this.name = 'RequestFailedError';
	}
}

/** How long the server wants to be left alone after a 429, when it says so. */
export function getRetryAfterMs(error: unknown): number | undefined {
	if (error instanceof RequestFailedError) return error.retryAfterMs;
	if (error instanceof HttpError && error.status === 429) return parseRetryAfter(error.headers);
	return undefined;
}

/**
 * Factory to create IndexerHttp instances.
 */
export function createIndexerHttp(config: IndexerHttpConfig): IndexerHttp {
	return new IndexerHttp(config);
}

/**
 * Remove a cookie jar for a deleted indexer.
 * Call this when an indexer is permanently removed.
 */
export function cleanupIndexerCookies(indexerId: string): void {
	cookieJars.delete(indexerId);
}
