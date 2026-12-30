/**
 * Secrets that can only be recognised by the shape of the download link, because
 * the parameter name alone says nothing.
 */

/**
 * A query parameter is secret when its name contains one of these, ignoring
 * case. Shared so that responses and log lines follow the same rule.
 */
export const SENSITIVE_PARAMS = [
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
 * Newznab-family indexers pass the account's key as `r=`, on links such as
 * `/getnzb/<id>.nzb&i=1&r=<key>`, `/nzb/<id>?r=`, `/api?...&r=` and `/rss?...&r=`.
 * `r` is far too generic to treat as a secret everywhere, and the first form has
 * no query string at all, so this matches on the text of the link. Works on a
 * bare URL and on a log line containing one.
 */
export function redactLinkShapeKey(input: string): string {
	return input.replace(
		/(?:\/getnzb\b|\/getrss\b|\/rss\b|\/nzb\/|\/api(?=[?&/]))[^\s"'<>#]*/gi,
		(link) => link.replace(/([?&](?:amp;)?r=)[^&\s"'<>#;,)]+/gi, '$1[REDACTED]')
	);
}
