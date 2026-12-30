/**
 * Cloudflare-aware fetch utility.
 *
 * Provides a simple fetch function that automatically falls back to
 * browser-based fetching when Cloudflare protection is detected.
 *
 * This can be used by components that don't have access to IndexerHttp
 * (like AuthManager, DownloadHandler) but still need Cloudflare bypass.
 */

import type { Cookie } from 'playwright-core';
import { isCloudflareProtected } from './CloudflareDetection';
import { rememberSolvedUserAgent } from './browser-session.js';
import { captchaSolverSettingsService, getCaptchaSolver } from '#lib/server/captcha/index.js';
import { createChildLogger } from '#lib/logging/index.js';

const logger = createChildLogger({ logDomain: 'indexers' as const });
import { decodeBuffer } from './EncodingUtils';
import { fetchFollowingRedirects } from '#lib/server/http/ssrf-protection.js';
import { headersForHost } from './own-hosts.js';

export interface CloudflareFetchOptions {
	method?: 'GET' | 'POST';
	headers?: Record<string, string>;
	/** The indexer's own sites: only they get its cookies and API key headers. */
	ownUrls: readonly string[];
	/** The address the operator typed in, which may be on the local network. */
	trustedPrivateOrigin?: string;
	body?: string;
	timeout?: number;
	/** If true, skip browser fallback and just return the CF-protected response */
	skipBrowserFallback?: boolean;
	/** Response encoding (default: UTF-8) */
	encoding?: string;
	/**
	 * Fetch a binary payload (e.g. a .torrent) instead of a document. The plain
	 * path keeps the raw bytes, and a challenged fetch asks the solver for the
	 * bytes through the browser context - the only route that passes a
	 * tracker's TLS-fingerprint gate (see issue #663).
	 */
	binary?: boolean;
}

export interface CloudflareFetchResult {
	body: string;
	/** Raw payload when `binary: true` was requested (e.g. .torrent bytes) */
	data?: Buffer;
	status: number;
	headers: Headers;
	url: string;
	/** True if the response came from browser fetch */
	usedBrowser: boolean;
}

/**
 * Turn the caller's `Cookie` header into cookies the browser can start with.
 *
 * The plain fetch carries the indexer's stored session, but the browser that
 * takes over on a challenge starts with an empty cookie jar - so a private
 * tracker answers it as an anonymous visitor. A definition that extracts its
 * download URL from a details page then matches its selectors against a login
 * page and reports "selector did not match" for a page it was never served
 * (#663). Everything the caller already has belongs in the browser too.
 */
function cookiesFromHeaders(headers: Record<string, string>, url: string): Cookie[] {
	const header = Object.entries(headers).find(([key]) => key.toLowerCase() === 'cookie')?.[1];
	if (!header) return [];

	const domain = new URL(url).hostname;
	const expires = Math.floor(Date.now() / 1000) + 30 * 24 * 60 * 60;
	const cookies: Cookie[] = [];
	for (const pair of header.split(';')) {
		const trimmed = pair.trim();
		const separator = trimmed.indexOf('=');
		if (separator <= 0) continue;
		cookies.push({
			name: trimmed.slice(0, separator),
			value: trimmed.slice(separator + 1),
			domain,
			path: '/',
			expires,
			httpOnly: false,
			secure: true,
			sameSite: 'Lax'
		});
	}
	return cookies;
}

/**
 * Fetch a URL with automatic Cloudflare bypass.
 *
 * First attempts a normal fetch. If Cloudflare is detected and the
 * captcha solver is available, falls back to browser-based fetching with the
 * caller's session cookies, so the browser sees the same authenticated site.
 */
export async function cloudflareFetch(
	url: string,
	options: CloudflareFetchOptions
): Promise<CloudflareFetchResult> {
	const {
		method = 'GET',
		headers = {},
		ownUrls,
		trustedPrivateOrigin,
		body,
		timeout = 30000,
		skipBrowserFallback = false,
		encoding = 'UTF-8',
		binary = false
	} = options;

	// Try normal fetch first
	const controller = new AbortController();
	const timeoutId = setTimeout(() => controller.abort(), timeout);

	try {
		const { response, url: finalUrl } = await fetchFollowingRedirects(
			url,
			{
				method,
				headersFor: (target) => headersForHost(headers, target, ownUrls),
				body,
				signal: controller.signal,
				trustedPrivateOrigin
			},
			timeout
		);

		// Get raw buffer and decode with proper encoding
		const arrayBuffer = await response.arrayBuffer();
		const buffer = Buffer.from(arrayBuffer);
		const { text: responseBody } = decodeBuffer(buffer, encoding);

		// Check for Cloudflare
		if (isCloudflareProtected(response.status, response.headers, responseBody)) {
			if (skipBrowserFallback) {
				return {
					body: responseBody,
					data: binary ? buffer : undefined,
					status: response.status,
					headers: response.headers,
					url: finalUrl,
					usedBrowser: false
				};
			}

			// Try browser fallback
			const solver = getCaptchaSolver();
			const captchaEnabled = captchaSolverSettingsService.isEnabled();
			if (!captchaEnabled) {
				logger.info(
					{
						url
					},
					'[cloudflareFetch] Cloudflare detected, captcha solver disabled'
				);
			} else if (solver.isAvailable()) {
				const host = new URL(url).hostname;
				logger.info(
					{
						url,
						host
					},
					'[cloudflareFetch] Cloudflare detected, using browser fallback'
				);

				const browserHeaders = headersForHost(headers, url, ownUrls);
				const browserResult = await solver.fetch({
					url,
					method,
					body,
					cookies: cookiesFromHeaders(browserHeaders, url),
					timeout: Math.ceil(timeout / 1000),
					binary,
					referer: browserHeaders.Referer
				});

				if (browserResult.success) {
					logger.info(
						{
							url,
							status: browserResult.status,
							bodyLength: browserResult.body.length
						},
						'[cloudflareFetch] Browser fetch succeeded'
					);

					const responseHeaders = new Headers();
					if (browserResult.headers) {
						for (const [key, value] of Object.entries(browserResult.headers)) {
							if (value !== undefined) {
								responseHeaders.set(key, value);
							}
						}
					}

					// Keep what the solve earned: a `cf_clearance` is bound to the
					// client that passed the challenge, so the replay must present
					// the same User-Agent (as IndexerHttp already does).
					rememberSolvedUserAgent(host, browserResult.userAgent);

					return {
						body: browserResult.body,
						data: binary ? browserResult.data : undefined,
						status: browserResult.status,
						headers: responseHeaders,
						url: browserResult.url,
						usedBrowser: true
					};
				}

				logger.warn(
					{
						url,
						error: browserResult.error
					},
					'[cloudflareFetch] Browser fetch failed'
				);
			}
		}

		// Return normal response
		return {
			body: responseBody,
			data: binary ? buffer : undefined,
			status: response.status,
			headers: response.headers,
			url: finalUrl,
			usedBrowser: false
		};
	} finally {
		clearTimeout(timeoutId);
	}
}
