/**
 * Secrets that can only be recognised by the shape of the download link, because
 * the parameter name alone says nothing.
 */

/**
 * nZEDb-family Newznab indexers hand out `/getnzb/<id>.nzb&i=1&r=<api key>`
 * (also `?r=` or `?id=<id>&r=`). `r` is far too generic to treat as a secret
 * everywhere, and the first form has no query string at all, so this matches on
 * the text of the link. Works on a bare URL and on a log line containing one.
 */
export function redactGetNzbKey(input: string): string {
	return input.replace(/\/getnzb\b[^\s"'<>#]*/gi, (link) =>
		link.replace(/([?&](?:amp;)?r=)[^&\s"'<>#;,)]+/gi, '$1[REDACTED]')
	);
}
