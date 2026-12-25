/**
 * URL Security Utilities
 *
 * Provides functions for safely handling URLs that may contain sensitive
 * information like API keys, passwords, and tokens.
 */

import { redactLinkShapeKey } from '#lib/shared/download-link-secrets.js';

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
	'cookie',
	'torrent_pass'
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

		// Rebuilt entry by entry: a magnet repeats `tr=`, and set() would drop all
		// but one of them.
		const params = [...parsed.searchParams].map(([key, value]): [string, string] => {
			const lowerKey = key.toLowerCase();
			// Magnet `tr=` values are themselves announce URLs that often carry a
			// passkey query parameter; recurse so those are redacted too.
			let safe = value;
			if (lowerKey === 'tr' || lowerKey === 'xs') {
				safe = value ? redactUrl(value) : value;
			} else if (SENSITIVE_PARAMS.some((param) => lowerKey.includes(param))) {
				safe = '[REDACTED]';
			}
			if (safe !== value) hasRedactions = true;
			return [key, safe];
		});
		if (hasRedactions) parsed.search = new URLSearchParams(params).toString();

		// Also check for Basic auth in URL (user:pass@host)
		if (parsed.username || parsed.password) {
			parsed.username = parsed.username ? '[REDACTED]' : '';
			parsed.password = parsed.password ? '[REDACTED]' : '';
			hasRedactions = true;
		}

		return redactLinkShapeKey(hasRedactions ? parsed.toString() : url);
	} catch {
		// If URL parsing fails, do a simple regex-based redaction
		return redactLinkShapeKey(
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
	'indexerGuid',
	// Falls back to the magnet or download link when no hash is known.
	'downloadId'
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
