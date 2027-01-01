/**
 * Similar recordings from ListenBrainz Labs (keyless), cached per recording.
 *
 * Session co-listening: listeners who played this recording also played these.
 * The endpoint answers up to 100 recordings per seed and wants roughly one
 * request per second, so requests pass a shared one-second gate and every
 * answer (including an empty list) is cached for 30 days in
 * `music_lookup_cache`. A failed call is never cached: the previous value, if
 * any, stays in place.
 */
import { eq } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { musicLookupCache } from '#lib/server/db/schema.js';

const BASE = 'https://labs.api.listenbrainz.org/similar-recordings/json';
/** The algorithm the 2026-12-31 probe used; the endpoint requires one. */
export const SIMILAR_RECORDINGS_ALGORITHM =
	'session_based_days_9000_session_300_contribution_5_threshold_15_limit_50_skip_30';
const REQUEST_TIMEOUT_MS = 8000;
const MIN_INTERVAL_MS = 1000;
const CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_RESULTS = 50;

export interface SimilarRecording {
	recordingMbid: string;
	title: string;
	artistName: string;
	releaseName: string | null;
	releaseMbid: string | null;
	score: number;
}

function cacheKey(recordingMbid: string): string {
	return `similar-rec:${recordingMbid}`;
}

function text(value: unknown): string | null {
	return typeof value === 'string' && value.trim() ? value : null;
}

/** The useful fields of the Labs response, best score first, deduped by recording. */
export function parseSimilarRecordings(body: unknown): SimilarRecording[] {
	if (!Array.isArray(body)) return [];
	const seen = new Set<string>();
	const rows: SimilarRecording[] = [];
	for (const raw of body) {
		if (!raw || typeof raw !== 'object') continue;
		const entry = raw as Record<string, unknown>;
		const recordingMbid = text(entry.recording_mbid);
		const title = text(entry.recording_name);
		if (!recordingMbid || !title || seen.has(recordingMbid)) continue;
		seen.add(recordingMbid);
		rows.push({
			recordingMbid,
			title,
			artistName: text(entry.artist_credit_name) ?? '',
			releaseName: text(entry.release_name),
			releaseMbid: text(entry.release_mbid),
			score: typeof entry.score === 'number' && Number.isFinite(entry.score) ? entry.score : 0
		});
	}
	return rows.sort((a, b) => b.score - a.score).slice(0, MAX_RESULTS);
}

/** Cached rows are already the parsed shape; re-validate rather than trust JSON. */
function parseCached(value: unknown): SimilarRecording[] | null {
	if (!Array.isArray(value)) return null;
	const rows: SimilarRecording[] = [];
	for (const raw of value) {
		if (!raw || typeof raw !== 'object') continue;
		const entry = raw as Record<string, unknown>;
		if (typeof entry.recordingMbid !== 'string' || !entry.recordingMbid) continue;
		rows.push({
			recordingMbid: entry.recordingMbid,
			title: typeof entry.title === 'string' ? entry.title : '',
			artistName: typeof entry.artistName === 'string' ? entry.artistName : '',
			releaseName: typeof entry.releaseName === 'string' ? entry.releaseName : null,
			releaseMbid: typeof entry.releaseMbid === 'string' ? entry.releaseMbid : null,
			score: typeof entry.score === 'number' && Number.isFinite(entry.score) ? entry.score : 0
		});
	}
	return rows;
}

function readCache(key: string, now: number): SimilarRecording[] | null {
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

function writeCache(key: string, value: SimilarRecording[], now: number): void {
	const payload = JSON.stringify(value);
	const fetchedAt = new Date(now).toISOString();
	db.insert(musicLookupCache)
		.values({ key, payload, fetchedAt })
		.onConflictDoUpdate({ target: musicLookupCache.key, set: { payload, fetchedAt } })
		.run();
}

export interface SimilarRecordingsOptions {
	fetchImpl?: typeof fetch;
	now?: () => number;
	sleep?: (ms: number) => Promise<void>;
}

export interface SimilarRecordingsClient {
	/**
	 * Recordings the listeners of one seed also played, or null when the Labs
	 * service could not answer. `[]` is a real answer: no neighbours known.
	 */
	forRecording(recordingMbid: string): Promise<SimilarRecording[] | null>;
}

export function createSimilarRecordingsClient(
	options: SimilarRecordingsOptions = {}
): SimilarRecordingsClient {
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
		async forRecording(recordingMbid: string): Promise<SimilarRecording[] | null> {
			const mbid = recordingMbid.trim();
			if (!mbid) return null;
			const key = cacheKey(mbid);
			const cached = readCache(key, now());
			if (cached) return cached;

			await gate();
			try {
				const query = new URLSearchParams({
					recording_mbids: mbid,
					algorithm: SIMILAR_RECORDINGS_ALGORITHM
				});
				const response = await fetchImpl(`${BASE}?${query}`, {
					headers: { accept: 'application/json' },
					signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
				});
				if (!response.ok) return null;
				const parsed = parseSimilarRecordings(await response.json());
				writeCache(key, parsed, now());
				return parsed;
			} catch {
				return null;
			}
		}
	};
}

export const similarRecordings = createSimilarRecordingsClient();
