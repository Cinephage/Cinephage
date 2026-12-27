/**
 * Similar artists from ListenBrainz Labs (keyless), cached per artist.
 *
 * The radio's similarity pool came from Deezer's related-artist list, which is
 * an approved-developer API for private non-commercial use. The Labs endpoint
 * is keyless and answers an artist's neighbours with scores, so it is the
 * primary source; the radio falls back to Deezer when this service cannot
 * answer. The Labs API allows roughly one request per second, so requests pass
 * a shared one-second gate and every answer (including an empty list) is
 * cached for 30 days in music_lookup_cache. A failed call is never cached: the
 * previous value, if any, stays in place.
 */
import { eq } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { musicLookupCache } from '#lib/server/db/schema.js';

const BASE = 'https://labs.api.listenbrainz.org/similar-artists/json';
/** The algorithm the 2026-12-25 probe used; the endpoint requires one. */
export const SIMILAR_ALGORITHM =
	'session_based_days_1825_session_300_contribution_3_threshold_10_limit_100_filter_True_skip_30';
const REQUEST_TIMEOUT_MS = 8000;
const MIN_INTERVAL_MS = 1000;
const CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_RESULTS = 50;

export interface SimilarArtist {
	mbid: string;
	name: string;
	score: number;
}

function cacheKey(artistMbid: string): string {
	return `similar:${artistMbid}`;
}

/** The useful fields of the Labs response list, best score first. */
export function parseSimilarArtists(body: unknown): SimilarArtist[] {
	if (!Array.isArray(body)) return [];
	const seen = new Set<string>();
	const rows: SimilarArtist[] = [];
	for (const raw of body) {
		if (!raw || typeof raw !== 'object') continue;
		const entry = raw as Record<string, unknown>;
		const mbid = typeof entry.artist_mbid === 'string' ? entry.artist_mbid.trim() : '';
		if (!mbid || seen.has(mbid)) continue;
		seen.add(mbid);
		rows.push({
			mbid,
			name: typeof entry.name === 'string' ? entry.name : '',
			score: typeof entry.score === 'number' && Number.isFinite(entry.score) ? entry.score : 0
		});
	}
	return rows.sort((a, b) => b.score - a.score).slice(0, MAX_RESULTS);
}

/** Cached rows are already the parsed shape; re-validate rather than trust JSON. */
function parseCached(value: unknown): SimilarArtist[] | null {
	if (!Array.isArray(value)) return null;
	const rows: SimilarArtist[] = [];
	for (const raw of value) {
		if (!raw || typeof raw !== 'object') continue;
		const entry = raw as Record<string, unknown>;
		if (typeof entry.mbid !== 'string' || !entry.mbid) continue;
		rows.push({
			mbid: entry.mbid,
			name: typeof entry.name === 'string' ? entry.name : '',
			score: typeof entry.score === 'number' && Number.isFinite(entry.score) ? entry.score : 0
		});
	}
	return rows;
}

function readCache(key: string, now: number): SimilarArtist[] | null {
	const row = db
		.select({ payload: musicLookupCache.payload, fetchedAt: musicLookupCache.fetchedAt })
		.from(musicLookupCache)
		.where(eq(musicLookupCache.key, key))
		.get();
	if (!row) return null;
	const age = now - Date.parse(row.fetchedAt);
	if (!Number.isFinite(age) || age < 0 || age > CACHE_TTL_MS) {
		db.delete(musicLookupCache).where(eq(musicLookupCache.key, key)).run();
		return null;
	}
	try {
		const parsed = parseCached(JSON.parse(row.payload));
		if (parsed) return parsed;
	} catch {
		// fall through to drop the unreadable row
	}
	db.delete(musicLookupCache).where(eq(musicLookupCache.key, key)).run();
	return null;
}

function writeCache(key: string, value: SimilarArtist[], now: number): void {
	const payload = JSON.stringify(value);
	const fetchedAt = new Date(now).toISOString();
	db.insert(musicLookupCache)
		.values({ key, payload, fetchedAt })
		.onConflictDoUpdate({ target: musicLookupCache.key, set: { payload, fetchedAt } })
		.run();
}

export interface SimilarArtistsOptions {
	fetchImpl?: typeof fetch;
	now?: () => number;
	sleep?: (ms: number) => Promise<void>;
}

export interface SimilarArtistsClient {
	/**
	 * Neighbouring artists for one MusicBrainz artist id, or null when the Labs
	 * service could not answer. `[]` is a real answer: no neighbours known.
	 */
	artistsFor(artistMbid: string): Promise<SimilarArtist[] | null>;
}

export function createSimilarArtistsClient(
	options: SimilarArtistsOptions = {}
): SimilarArtistsClient {
	const fetchImpl = options.fetchImpl ?? fetch;
	const now = options.now ?? Date.now;
	const sleep =
		options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
	let nextAt = 0;

	async function gate(): Promise<void> {
		const at = Math.max(now(), nextAt);
		nextAt = at + MIN_INTERVAL_MS;
		if (at > now()) await sleep(at - now());
	}

	return {
		async artistsFor(artistMbid: string): Promise<SimilarArtist[] | null> {
			const mbid = artistMbid.trim();
			if (!mbid) return null;
			const key = cacheKey(mbid);
			const cached = readCache(key, now());
			if (cached) return cached;

			await gate();
			try {
				const url = `${BASE}?artist_mbids=${encodeURIComponent(mbid)}&algorithm=${SIMILAR_ALGORITHM}`;
				const response = await fetchImpl(url, {
					headers: { accept: 'application/json' },
					signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
				});
				if (!response.ok) return null;
				const parsed = parseSimilarArtists(await response.json());
				writeCache(key, parsed, now());
				return parsed;
			} catch {
				return null;
			}
		}
	};
}

export const similarArtists = createSimilarArtistsClient();
