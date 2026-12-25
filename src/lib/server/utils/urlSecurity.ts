/**
 * URL Security Utilities
 *
 * Provides functions for safely handling URLs that may contain sensitive
 * information like API keys, passwords, and tokens.
 */

import { redactGetNzbKey } from '#lib/shared/download-link-secrets.js';

/**
 * Sensitive URL parameter names that should be redacted.
 * Case-insensitive matching is used.
 */
const SENSITIVE_PARAMS = [
	'apikey',
	'api_key',
	'api-key',
	'password',
	'passwd',
	'pwd',
	'secret',
	'token',
	'access_token',
	'auth',
	'authorization',
	'key',
	'credential',
	'session',
	'cookie'
];

/**
 * Redact sensitive parameters from a URL for safe logging/display.
 * Replaces sensitive parameter values with '[REDACTED]'.
 *
 * @param url - The URL to redact
 * @returns The URL with sensitive parameters redacted
 *
 * @example
 * redactUrl('https://example.com/api?apikey=secret123&name=test')
 * // Returns: 'https://example.com/api?apikey=[REDACTED]&name=test'
 */
export function redactUrl(url: string): string {
	if (!url) return url;

	try {
		const parsed = new URL(url);
		let hasRedactions = false;

		for (const [key] of parsed.searchParams) {
			const lowerKey = key.toLowerCase();
			// Magnet `tr=` values are themselves announce URLs that often carry a
			// passkey query parameter; recurse so those are redacted too.
			if (lowerKey === 'tr' || lowerKey === 'xs') {
				const value = parsed.searchParams.get(key);
				if (value) {
					const nested = redactUrl(value);
					if (nested !== value) {
						parsed.searchParams.set(key, nested);
						hasRedactions = true;
					}
				}
				continue;
			}
			if (SENSITIVE_PARAMS.some((param) => lowerKey.includes(param))) {
				parsed.searchParams.set(key, '[REDACTED]');
				hasRedactions = true;
			}
		}

		// Also check for Basic auth in URL (user:pass@host)
		if (parsed.username || parsed.password) {
			parsed.username = parsed.username ? '[REDACTED]' : '';
			parsed.password = parsed.password ? '[REDACTED]' : '';
			hasRedactions = true;
		}

		return redactGetNzbKey(hasRedactions ? parsed.toString() : url);
	} catch {
		// If URL parsing fails, do a simple regex-based redaction
		return redactGetNzbKey(
			url.replace(
				/([?&])(apikey|api_key|api-key|password|secret|token|key)=([^&]*)/gi,
				'$1$2=[REDACTED]'
			)
		);
	}
}

/** Fields of a release, or of a stored row about one, that can hold a link. */
const RELEASE_LINK_FIELDS = [
	'downloadUrl',
	'magnetUrl',
	'commentsUrl',
	'guid',
	'indexerGuid'
] as const;

/**
 * Redact every link-bearing field before a release leaves the server.
 *
 * The guid is included because ResponseParser falls back to the download URL
 * when a definition has no guid mapping, and `magnetUrl` can carry tracker
 * passkeys inside its `tr=` parameters.
 */
export function redactReleaseLinks<T extends object>(release: T): T {
	const safe = { ...release } as Record<string, unknown>;
	for (const field of RELEASE_LINK_FIELDS) {
		const value = safe[field];
		if (typeof value === 'string') safe[field] = redactUrl(value);
	}
	const torrent = safe.torrent as { magnetUrl?: string } | undefined;
	if (torrent?.magnetUrl) {
		safe.torrent = { ...torrent, magnetUrl: redactUrl(torrent.magnetUrl) };
	}
	return safe as T;
}

/**
 * Whether a link is the one a response showed: a caller sends back what it was
 * given, and responses redact keys.
 */
export function isShownLink(link: string | null | undefined, shown: string): boolean {
	return !!link && (link === shown || redactUrl(link) === shown);
}
