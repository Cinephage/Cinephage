/**
 * M3U playlist parsing: the channels of a playlist, and what each line around
 * them says about how to show and fetch them.
 */

export interface M3uEntry {
	tvgId?: string;
	tvgName?: string;
	tvgLogo?: string;
	groupTitle?: string;
	/** Channel number the playlist asks for. */
	number: string | null;
	name: string;
	url: string;
	/** Headers this channel's source wants, from `#EXTVLCOPT` or the URL itself. */
	headers?: Record<string, string>;
	attributes: Record<string, string>;
}

export interface ParsedM3u {
	entries: M3uEntry[];
	headerEpgUrl: string | null;
}

/** The comma before the name is the first one outside quotes: values hold commas too. */
const EXTINF = /^#EXTINF:((?:"[^"]*"|[^",])*),(.*)$/;
/** A stray quote leaves nothing outside them to split on. */
const EXTINF_UNBALANCED = /^#EXTINF:([^,]*),(.*)$/;

const NUMBER_ATTRIBUTES = ['tvg-chno', 'channel-number', 'tvg-num'];

/** Spellings players accept, by the header they set. */
const HEADER_NAMES: Record<string, string> = {
	'http-user-agent': 'User-Agent',
	'user-agent': 'User-Agent',
	'http-referrer': 'Referer',
	'http-referer': 'Referer',
	referrer: 'Referer',
	referer: 'Referer',
	'http-origin': 'Origin',
	origin: 'Origin',
	'http-cookie': 'Cookie',
	cookie: 'Cookie'
};

export function parseM3u(content: string): ParsedM3u {
	const entries: M3uEntry[] = [];
	let headerEpgUrl: string | null = null;

	let attributes: Record<string, string> = {};
	let name = '';
	let group = '';
	let headers: Record<string, string> = {};

	for (const rawLine of content.split('\n')) {
		const line = rawLine.trim();

		if (line.startsWith('#EXTM3U')) {
			headerEpgUrl = headerEpgUrlOf(parseM3uAttributes(line.slice('#EXTM3U'.length)));
		} else if (line.startsWith('#EXTINF:')) {
			const match = line.match(EXTINF) ?? line.match(EXTINF_UNBALANCED);
			if (match) {
				attributes = parseM3uAttributes(match[1]);
				name = match[2].trim();
			}
		} else if (line.startsWith('#EXTGRP:')) {
			group = line.slice('#EXTGRP:'.length).trim();
		} else if (line.startsWith('#EXTVLCOPT:')) {
			const option = line.slice('#EXTVLCOPT:'.length);
			const at = option.indexOf('=');
			if (at > 0) addHeader(headers, option.slice(0, at), option.slice(at + 1));
		} else if (line && !line.startsWith('#')) {
			const source = splitUrlHeaders(line);
			Object.assign(headers, source.headers);
			entries.push({
				tvgId: attributes['tvg-id'],
				tvgName: attributes['tvg-name'],
				tvgLogo: attributes['tvg-logo'],
				groupTitle: attributes['group-title'] || group || undefined,
				number: channelNumberOf(attributes),
				name: name || attributes['tvg-name']?.trim() || 'Unknown',
				url: source.url,
				headers: Object.keys(headers).length > 0 ? headers : undefined,
				attributes
			});

			// Reset for next entry
			attributes = {};
			name = '';
			group = '';
			headers = {};
		}
	}

	return { entries, headerEpgUrl };
}

function parseM3uAttributes(attributesString: string): Record<string, string> {
	const attributes: Record<string, string> = {};
	const attrRegex = /([A-Za-z0-9_-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s,]+))/g;
	let attrMatch: RegExpExecArray | null;

	while ((attrMatch = attrRegex.exec(attributesString)) !== null) {
		const key = attrMatch[1].toLowerCase();
		const value = attrMatch[2] ?? attrMatch[3] ?? attrMatch[4] ?? '';
		attributes[key] = value;
	}

	return attributes;
}

function channelNumberOf(attributes: Record<string, string>): string | null {
	for (const key of NUMBER_ATTRIBUTES) {
		const value = attributes[key]?.trim();
		if (value) return value;
	}
	return null;
}

/** `http://host/stream|User-Agent=...&Referer=...`, as Kodi writes it. */
function splitUrlHeaders(line: string): { url: string; headers: Record<string, string> } {
	const headers: Record<string, string> = {};
	const at = line.indexOf('|');
	if (at < 0) return { url: line, headers };

	for (const pair of line.slice(at + 1).split('&')) {
		const equals = pair.indexOf('=');
		if (equals <= 0) continue;
		let value = pair.slice(equals + 1);
		try {
			value = decodeURIComponent(value);
		} catch {
			// Not encoded: take it as written.
		}
		addHeader(headers, pair.slice(0, equals), value);
	}
	return { url: line.slice(0, at).trim(), headers };
}

function addHeader(headers: Record<string, string>, key: string, rawValue: string): void {
	const header = HEADER_NAMES[key.trim().toLowerCase()];
	const value = rawValue.trim().replace(/^"(.*)"$/, '$1');
	// Anything else would make the request itself fail.
	if (header && /^[\x20-\x7e]+$/.test(value)) headers[header] = value;
}

function headerEpgUrlOf(attributes: Record<string, string>): string | null {
	const raw = attributes['x-tvg-url'] ?? attributes['url-tvg'] ?? attributes['tvg-url'];
	if (!raw) return null;

	for (const candidateRaw of raw.split(',')) {
		const candidate = candidateRaw.trim();
		if (!candidate) continue;
		try {
			return new URL(candidate).toString();
		} catch {
			// Try next candidate
		}
	}

	return null;
}
