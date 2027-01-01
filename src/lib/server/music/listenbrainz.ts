/**
 * ListenBrainz lookups for a personal music list: the release behind a
 * recording, and how many people listen to a release group.
 *
 * The per-artist "top recordings / top release groups" endpoints answer 401
 * for anything not already cached unless a user token is supplied ("due to bad
 * actors and AI scrapers", seen 2026-12-31), so they are not a keyless source.
 * The per-entity lookups used here are cheap and keyless: LB metadata for
 * recording -> release, and `/1/popularity/...` for listen counts. Every answer
 * is cached in `music_lookup_cache`; a failed request is never cached.
 */
import { eq } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { musicLookupCache } from '#lib/server/db/schema.js';

const BASE = 'https://api.listenbrainz.org';
const REQUEST_TIMEOUT_MS = 10_000;
const MIN_INTERVAL_MS = 1000;
const METADATA_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const POPULARITY_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const BATCH_SIZE = 40;

export interface RecordingRelease {
	releaseGroupMbid: string;
	releaseName: string | null;
	year: number | null;
	albumArtistName: string | null;
}

export interface ReleaseGroupPopularity {
	listenCount: number;
	userCount: number;
}

function nonEmptyText(value: unknown): string | null {
	return typeof value === 'string' && value.trim() ? value : null;
}

/** `/1/metadata/recording/?...&inc=release`: one release (usually the original) per recording. */
export function parseRecordingReleases(body: unknown): Map<string, RecordingRelease | null> {
	const out = new Map<string, RecordingRelease | null>();
	if (!body || typeof body !== 'object' || Array.isArray(body)) return out;
	for (const [recordingMbid, raw] of Object.entries(body as Record<string, unknown>)) {
		const release =
			raw && typeof raw === 'object' ? (raw as Record<string, unknown>).release : null;
		if (!release || typeof release !== 'object') {
			out.set(recordingMbid, null);
			continue;
		}
		const entry = release as Record<string, unknown>;
		const releaseGroupMbid = nonEmptyText(entry.release_group_mbid);
		if (!releaseGroupMbid) {
			out.set(recordingMbid, null);
			continue;
		}
		out.set(recordingMbid, {
			releaseGroupMbid,
			releaseName: nonEmptyText(entry.name),
			year: typeof entry.year === 'number' && Number.isFinite(entry.year) ? entry.year : null,
			albumArtistName: nonEmptyText(entry.album_artist_name)
		});
	}
	return out;
}

/** `/1/popularity/release-group`: a list of `{ release_group_mbid, total_listen_count, ... }`. */
export function parseReleaseGroupPopularity(
	body: unknown
): Map<string, ReleaseGroupPopularity | null> {
	const out = new Map<string, ReleaseGroupPopularity | null>();
	if (!Array.isArray(body)) return out;
	for (const raw of body) {
		if (!raw || typeof raw !== 'object') continue;
		const entry = raw as Record<string, unknown>;
		const mbid = nonEmptyText(entry.release_group_mbid);
		if (!mbid) continue;
		const listens =
			typeof entry.total_listen_count === 'number' && Number.isFinite(entry.total_listen_count)
				? entry.total_listen_count
				: null;
		if (listens === null) {
			out.set(mbid, null);
			continue;
		}
		const users =
			typeof entry.total_user_count === 'number' && Number.isFinite(entry.total_user_count)
				? entry.total_user_count
				: 0;
		out.set(mbid, { listenCount: listens, userCount: users });
	}
	return out;
}

/** undefined = not cached; null = looked up and had no answer. */
function readCache(key: string, now: number, ttlMs: number): unknown | undefined {
	const row = db
		.select({ payload: musicLookupCache.payload, fetchedAt: musicLookupCache.fetchedAt })
		.from(musicLookupCache)
		.where(eq(musicLookupCache.key, key))
		.get();
	if (!row) return undefined;
	const age = now - Date.parse(row.fetchedAt);
	if (!Number.isFinite(age) || age < 0 || age > ttlMs) {
		db.delete(musicLookupCache).where(eq(musicLookupCache.key, key)).run();
		return undefined;
	}
	try {
		return JSON.parse(row.payload) as unknown;
	} catch {
		db.delete(musicLookupCache).where(eq(musicLookupCache.key, key)).run();
		return undefined;
	}
}

function writeCache(key: string, value: unknown, now: number): void {
	const payload = JSON.stringify(value);
	const fetchedAt = new Date(now).toISOString();
	db.insert(musicLookupCache)
		.values({ key, payload, fetchedAt })
		.onConflictDoUpdate({ target: musicLookupCache.key, set: { payload, fetchedAt } })
		.run();
}

export interface ListenBrainzOptions {
	fetchImpl?: typeof fetch;
	now?: () => number;
	sleep?: (ms: number) => Promise<void>;
}

export interface ListenBrainzClient {
	/** Release behind each recording; recordings without a release are absent. */
	recordingReleases(recordingMbids: string[]): Promise<Map<string, RecordingRelease>>;
	/** Listen counts for each release group; groups without a count are absent. */
	releaseGroupPopularity(releaseGroupMbids: string[]): Promise<Map<string, ReleaseGroupPopularity>>;
}

export function createListenBrainzClient(options: ListenBrainzOptions = {}): ListenBrainzClient {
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

	async function recordingReleases(
		recordingMbids: string[]
	): Promise<Map<string, RecordingRelease>> {
		const unique = [...new Set(recordingMbids.map((id) => id.trim()).filter(Boolean))];
		const out = new Map<string, RecordingRelease>();
		const misses: string[] = [];
		for (const mbid of unique) {
			const cached = readCache(`lb-rec-release:${mbid}`, now(), METADATA_TTL_MS);
			if (cached === undefined) {
				misses.push(mbid);
			} else if (cached && typeof cached === 'object') {
				const value = cached as RecordingRelease;
				if (typeof value.releaseGroupMbid === 'string' && value.releaseGroupMbid) {
					out.set(mbid, value);
				}
			}
		}

		for (let start = 0; start < misses.length; start += BATCH_SIZE) {
			const batch = misses.slice(start, start + BATCH_SIZE);
			await gate();
			try {
				const query = new URLSearchParams({
					recording_mbids: batch.join(','),
					inc: 'release'
				});
				const response = await fetchImpl(`${BASE}/1/metadata/recording/?${query}`, {
					headers: { accept: 'application/json' },
					signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
				});
				if (!response.ok) continue;
				const parsed = parseRecordingReleases(await response.json());
				const at = now();
				for (const mbid of batch) {
					const value = parsed.get(mbid) ?? null;
					writeCache(`lb-rec-release:${mbid}`, value, at);
					if (value) out.set(mbid, value);
				}
			} catch {
				// A failed batch stays uncached; the next request tries again.
			}
		}
		return out;
	}

	async function releaseGroupPopularity(
		releaseGroupMbids: string[]
	): Promise<Map<string, ReleaseGroupPopularity>> {
		const unique = [...new Set(releaseGroupMbids.map((id) => id.trim()).filter(Boolean))];
		const out = new Map<string, ReleaseGroupPopularity>();
		const misses: string[] = [];
		for (const mbid of unique) {
			const cached = readCache(`lb-rg-pop:${mbid}`, now(), POPULARITY_TTL_MS);
			if (cached === undefined) {
				misses.push(mbid);
			} else if (cached && typeof cached === 'object') {
				const value = cached as ReleaseGroupPopularity;
				if (typeof value.listenCount === 'number') out.set(mbid, value);
			}
		}

		for (let start = 0; start < misses.length; start += BATCH_SIZE) {
			const batch = misses.slice(start, start + BATCH_SIZE);
			await gate();
			try {
				const response = await fetchImpl(`${BASE}/1/popularity/release-group`, {
					method: 'POST',
					headers: { accept: 'application/json', 'content-type': 'application/json' },
					body: JSON.stringify({ release_group_mbids: batch }),
					signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
				});
				if (!response.ok) continue;
				const parsed = parseReleaseGroupPopularity(await response.json());
				const at = now();
				for (const mbid of batch) {
					const value = parsed.get(mbid) ?? null;
					writeCache(`lb-rg-pop:${mbid}`, value, at);
					if (value) out.set(mbid, value);
				}
			} catch {
				// A failed batch stays uncached; the next request tries again.
			}
		}
		return out;
	}

	return { recordingReleases, releaseGroupPopularity };
}

export const listenBrainz = createListenBrainzClient();
