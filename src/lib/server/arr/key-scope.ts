/**
 * What an API key limited to the Radarr, Sonarr and Prowlarr-compatible layer can reach: the
 * layer itself, and the few Cinephage routes the layer calls to do its work.
 */

const LAYER = ['/api/radarr/', '/api/sonarr/', '/api/prowlarr/'];

/** Open to such a key only when the layer makes the call, never from outside. */
const CALLED_BY_LAYER = [
	/^\/api\/library\/(movies|series|seasons|episodes)(\/|$)/,
	/^\/api\/queue\//,
	/^\/api\/search$/,
	/^\/api\/download\/grab$/,
	/^\/api\/settings\/blocklist$/
];

export function isArrCompatPath(path: string): boolean {
	return LAYER.some((prefix) => path.startsWith(prefix));
}

/** `path` has no BASE_PATH and no query. */
export function isCalledByArrCompat(path: string): boolean {
	return CALLED_BY_LAYER.some((pattern) => pattern.test(path));
}
