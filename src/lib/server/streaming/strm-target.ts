/**
 * Read a library `.strm` shortcut's launch URL for the player.
 *
 * The file text embeds the owner's streaming API key in Cinephage session
 * URLs, so it is never served to a client. The server reads it and returns a
 * sanitised launch target instead: same-origin Cinephage session URLs lose
 * their `api_key` (the player uses its session cookie), while external URLs
 * pass through unchanged because the player has to resolve them itself.
 */

import { readFile } from 'node:fs/promises';

const MAX_STRM_BYTES = 64 * 1024;

export function sanitizeStrmStreamUrl(rawUrl: string): string | null {
	let parsed: URL;
	try {
		parsed = new URL(rawUrl);
	} catch {
		return null;
	}
	if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
	if (parsed.pathname.startsWith('/api/streaming/session/')) {
		parsed.searchParams.delete('api_key');
		return `${parsed.pathname}${parsed.search}`;
	}
	return parsed.toString();
}

export function firstStrmStreamUrl(text: string): string | null {
	for (const rawLine of text.split(/\r?\n/)) {
		const line = rawLine.replace(/^\uFEFF/, '').trim();
		if (!line) continue;
		if (!/^https?:\/\//i.test(line)) continue;
		const sanitized = sanitizeStrmStreamUrl(line);
		if (sanitized) return sanitized;
	}
	return null;
}

export async function readStrmStreamUrl(absolutePath: string): Promise<string | null> {
	try {
		const text = await readFile(absolutePath, 'utf8');
		if (text.length > MAX_STRM_BYTES) return null;
		return firstStrmStreamUrl(text);
	} catch {
		return null;
	}
}
