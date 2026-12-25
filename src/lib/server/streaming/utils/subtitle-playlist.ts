/**
 * Resolve one HLS subtitle media playlist to the subtitle file it points at.
 *
 * Some providers (vixsrc) expose WebVTT only as an `#EXT-X-MEDIA:TYPE=SUBTITLES`
 * rendition: a one-segment media playlist whose body is a URL to the real .vtt.
 * The session proxy serves a subtitle track as a single WebVTT file, so following
 * that indirection is the proxy's job, not the player's. Returns null when the
 * body is not an HLS playlist.
 */
export function resolveSubtitleSegmentUrl(body: string, baseUrl: string): string | null {
	if (!/^\s*#EXTM3U/i.test(body)) return null;
	for (const rawLine of body.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (line === '' || line.startsWith('#')) continue;
		try {
			return new URL(line, baseUrl).toString();
		} catch {
			return null;
		}
	}
	return null;
}
