/**
 * Preserve the credential a client presented on a live stream request in every
 * rewritten playlist/segment URL.
 *
 * The stream routes are token-only: a player's signed play token (or a media
 * server's streaming API key) arrives on the playlist URL, and the rewritten
 * segment URLs must carry it too or the first segment request is rejected.
 */
export function streamAuthQuery(url: URL): string {
	const params = new URLSearchParams();
	const token = url.searchParams.get('token');
	const apiKey = url.searchParams.get('api_key');
	if (token) params.set('token', token);
	if (apiKey) params.set('api_key', apiKey);
	const query = params.toString();
	return query ? `&${query}` : '';
}
