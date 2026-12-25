/**
 * Links of search results are redacted before they reach the client, so a grab
 * of one of those results comes back without its secrets. The real links are
 * remembered here and looked up by exact match: nothing is ever substituted into
 * a string the caller supplied, so a caller cannot choose where a secret goes.
 *
 * In memory only. After a restart, or once an entry expires, the grab is refused
 * and the search has to be repeated.
 */

import { redactReleaseLinks } from '#lib/server/utils/urlSecurity.js';

const TTL_MS = 60 * 60 * 1000;
const MAX_LINKS = 20_000;

/** Fields a client sends back to grab a result. */
const GRAB_FIELDS = ['downloadUrl', 'magnetUrl', 'guid'] as const;

interface Remembered {
	link: string;
	indexerName?: string;
	expires: number;
}

/** Title and redacted link, then indexer id. Insertion order is eviction order. */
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

function remember(release: SearchRelease, real: string, redacted: string): void {
	const key = `${release.title}\n${redacted}`;
	const byIndexer = remembered.get(key) ?? new Map<string, Remembered>();
	byIndexer.set(release.indexerId ?? '', {
		link: real,
		indexerName: release.indexerName,
		expires: Date.now() + TTL_MS
	});
	remembered.delete(key);
	remembered.set(key, byIndexer);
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
	const byIndexer = remembered.get(`${release.title}\n${redacted}`);
	const links = new Set<string>();
	for (const [indexerId, entry] of byIndexer ?? []) {
		if (entry.expires <= Date.now()) continue;
		if (release.indexerId) {
			if (indexerId !== release.indexerId) continue;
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
