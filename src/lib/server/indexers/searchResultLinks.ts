/**
 * Links of search results are redacted before they reach the client, so a grab
 * of one of those results comes back without its secrets. The real links are
 * remembered here and looked up by exact match: nothing is ever substituted into
 * a string the caller supplied, so a caller cannot choose where a secret goes.
 *
 * In memory only. After a restart, or once an entry expires, the grab is refused
 * and the search has to be repeated.
 */

import { redactReleaseLinks, redactUrl } from '#lib/server/utils/urlSecurity.js';

const TTL_MS = 60 * 60 * 1000;
const MAX_LINKS = 20_000;
/** Results that look the same once redacted. Only an odd feed has many. */
const MAX_ALIKE = 20;

/** Fields a client sends back to grab a result. */
const GRAB_FIELDS = ['downloadUrl', 'magnetUrl', 'guid'] as const;

interface Remembered {
	link: string;
	indexerId: string;
	guid: string;
	indexerName?: string;
	expires: number;
}

/**
 * Title and redacted link, then indexer id and redacted guid. Insertion order is
 * eviction order, and so also the order of expiry.
 */
const remembered = new Map<string, Map<string, Remembered>>();

interface SearchRelease {
	title: string;
	indexerId?: string;
	indexerName?: string;
	downloadUrl?: string | null;
	magnetUrl?: string | null;
	guid?: string | null;
	torrent?: { magnetUrl?: string };
}

interface GrabbedRelease {
	title: string;
	indexerId?: string;
	indexerName?: string;
	downloadUrl?: string;
	magnetUrl?: string;
	guid?: string;
	commentsUrl?: string;
}

const isRedacted = (value: string | undefined): boolean =>
	!!value && /(\[|%(25)*5B)REDACTED(\]|%(25)*5D)/i.test(value);

/** release/push trims the title, so both sides do. */
const keyOf = (title: string, redacted: string): string => `${title.trim()}\n${redacted}`;

/** Drop what has expired, so that it does not take up room under the limit. */
function sweep(now: number): void {
	for (const [key, entries] of remembered) {
		// Entries are kept oldest first, so the last one expires last.
		if ([...entries.values()].at(-1)!.expires > now) return;
		remembered.delete(key);
	}
}

function remember(release: SearchRelease, real: string, redacted: string): void {
	const now = Date.now();
	sweep(now);
	const key = keyOf(release.title, redacted);
	const entries = remembered.get(key) ?? new Map<string, Remembered>();
	const indexerId = release.indexerId ?? '';
	const guid = redactUrl(release.guid ?? '');
	const id = `${indexerId}\n${guid}`;
	entries.delete(id);
	entries.set(id, {
		link: real,
		indexerId,
		guid,
		indexerName: release.indexerName,
		expires: now + TTL_MS
	});
	if (entries.size > MAX_ALIKE) entries.delete(entries.keys().next().value!);
	remembered.delete(key);
	remembered.set(key, entries);
	if (remembered.size > MAX_LINKS) remembered.delete(remembered.keys().next().value!);
}

/** Redact a search result for the response and remember what was taken out. */
export function redactSearchRelease<T extends SearchRelease>(release: T): T {
	const safe = redactReleaseLinks(release);
	for (const field of GRAB_FIELDS) {
		const real = release[field];
		const redacted = safe[field];
		if (real && redacted && real !== redacted) remember(release, real, redacted);
	}
	const magnet = release.torrent?.magnetUrl;
	if (magnet && safe.torrent?.magnetUrl && magnet !== safe.torrent.magnetUrl) {
		remember(release, magnet, safe.torrent.magnetUrl);
	}
	return safe;
}

function lookup(release: GrabbedRelease, redacted: string): string | undefined {
	const links = new Set<string>();
	for (const entry of remembered.get(keyOf(release.title, redacted))?.values() ?? []) {
		if (entry.expires <= Date.now()) continue;
		// A pushed release has no guid; then every guid is a candidate.
		if (release.guid && entry.guid !== release.guid) continue;
		if (release.indexerId) {
			if (entry.indexerId !== release.indexerId) continue;
		} else if (release.indexerName && entry.indexerName !== release.indexerName) {
			continue;
		}
		links.add(entry.link);
	}
	// Two indexers can share a name and a redacted link: never guess between them.
	return links.size === 1 ? [...links][0] : undefined;
}

/**
 * Put the real links back into a release a client wants to grab. Returns null
 * when a redacted link is not (or no longer) known.
 *
 * A redacted comments link is dropped instead: it is not needed to download,
 * can belong to a third party, and is used as a Referer and fallback address.
 */
export function resolveGrabbedRelease<T extends GrabbedRelease>(release: T): T | null {
	const resolved = { ...release };
	for (const field of GRAB_FIELDS) {
		const value = release[field];
		if (!value || !isRedacted(value)) continue;
		const real = lookup(release, value);
		if (!real) return null;
		resolved[field] = real;
	}
	if (isRedacted(resolved.commentsUrl)) delete resolved.commentsUrl;
	return resolved;
}
