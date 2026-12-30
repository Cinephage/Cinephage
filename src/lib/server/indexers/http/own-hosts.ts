/**
 * Which hosts may see an indexer's session cookies and API key headers.
 *
 * A download link comes from a feed or from whoever asks for the grab, and it
 * can redirect anywhere. The account belongs to the indexer's own sites only.
 */

/** Say nothing about the account, so any host may have them. */
const HARMLESS_HEADERS = new Set(['accept', 'accept-language', 'content-type', 'user-agent']);

/** True for a site of the indexer, a subdomain of one, and nothing else on the same machine. */
export function isOwnHost(url: string, ownUrls: readonly string[]): boolean {
	const target = URL.parse(url);
	if (!target) return false;

	return ownUrls.some((ownUrl) => {
		const own = URL.parse(ownUrl);
		if (!own || own.port !== target.port) return false;
		const host = own.hostname.replace(/^www\./, '');
		return target.hostname === host || target.hostname.endsWith(`.${host}`);
	});
}

/** The headers as they are for the indexer's own sites, without the account for others. */
export function headersForHost(
	headers: Record<string, string>,
	url: string,
	ownUrls: readonly string[]
): Record<string, string> {
	if (isOwnHost(url, ownUrls)) return headers;

	const allowed: Record<string, string> = {};
	for (const [name, value] of Object.entries(headers)) {
		if (HARMLESS_HEADERS.has(name.toLowerCase())) {
			allowed[name] = value;
		} else if (name.toLowerCase() === 'referer') {
			// The page address can carry a key; some hosts only look at the site.
			const referer = URL.parse(value);
			if (referer) allowed[name] = `${referer.origin}/`;
		}
	}
	return allowed;
}
