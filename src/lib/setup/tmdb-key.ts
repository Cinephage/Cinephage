/**
 * TMDB shows two keys: the short API key, which Cinephage uses, and a long
 * access token that holds the short one. Whichever was pasted, this gives the
 * short one; anything else comes back as it is.
 */
export function readTmdbKey(pasted: string): string {
	const text = pasted.trim();
	const payload = /^[\w-]+\.([\w-]+)\.[\w-]+$/.exec(text)?.[1];
	if (!payload) return text;
	try {
		const { aud } = JSON.parse(atob(payload.replaceAll('-', '+').replaceAll('_', '/')));
		return typeof aud === 'string' ? aud : text;
	} catch {
		return text;
	}
}
