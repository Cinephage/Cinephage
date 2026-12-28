/**
 * Track lyrics, cached from LRCLIB (keyless).
 *
 * The cache keeps misses too: a track the provider has no lyrics for is stored
 * as `source = 'none'` and not asked again for a week, while a hit lasts a
 * month. Fetching happens on demand from the track endpoint; nothing here may
 * fail playback or block longer than one short timeout.
 */
import { eq } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { albums, artists, musicLyrics, tracks } from '#lib/server/db/schema.js';
import { createChildLogger } from '#lib/logging/index.js';

const logger = createChildLogger({ module: 'MusicLyrics', logDomain: 'system' });

const HIT_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MISS_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 8000;
const LRCLIB_BASE = 'https://lrclib.net/api';
const USER_AGENT = 'Cinephage/1.0 (self-hosted music library)';

export interface LyricsView {
	trackId: string;
	source: 'lrclib' | 'none';
	plain: string | null;
	synced: string | null;
	instrumental: boolean;
	fetchedAt: number;
}

export type LyricsOutcome =
	| { status: 'ok'; lyrics: LyricsView }
	| { status: 'missing' }
	| { status: 'unavailable'; detail: string };

interface LrclibRecord {
	syncedLyrics?: string | null;
	plainLyrics?: string | null;
	instrumental?: boolean | null;
}

interface TrackIdentity {
	id: string;
	title: string;
	durationSec: number | null;
	albumTitle: string;
	artistName: string;
}

function trackIdentity(trackId: string): TrackIdentity | null {
	const row = db
		.select({
			id: tracks.id,
			title: tracks.title,
			durationSec: tracks.duration,
			albumTitle: albums.title,
			artistName: artists.name
		})
		.from(tracks)
		.innerJoin(albums, eq(tracks.albumId, albums.id))
		.innerJoin(artists, eq(albums.artistId, artists.id))
		.where(eq(tracks.id, trackId))
		.get();
	return row ?? null;
}

function storedView(trackId: string): (LyricsView & { fresh: boolean }) | null {
	const row = db.select().from(musicLyrics).where(eq(musicLyrics.trackId, trackId)).get();
	if (!row) return null;
	const ttl = row.source === 'none' ? MISS_TTL_MS : HIT_TTL_MS;
	return {
		trackId: row.trackId,
		source: row.source === 'none' ? 'none' : 'lrclib',
		plain: row.plain,
		synced: row.synced,
		instrumental: Boolean(row.instrumental),
		fetchedAt: row.fetchedAt,
		fresh: Date.now() - row.fetchedAt < ttl
	};
}

function save(trackId: string, source: 'lrclib' | 'none', record: LrclibRecord | null): LyricsView {
	const fetchedAt = Date.now();
	const plain =
		typeof record?.plainLyrics === 'string' && record.plainLyrics.trim()
			? record.plainLyrics.trim()
			: null;
	const synced =
		typeof record?.syncedLyrics === 'string' && record.syncedLyrics.trim()
			? record.syncedLyrics.trim()
			: null;
	const instrumental = record?.instrumental === true;
	const finalSource: 'lrclib' | 'none' = plain || synced || instrumental ? source : 'none';

	db.insert(musicLyrics)
		.values({
			trackId,
			source: finalSource,
			plain: finalSource === 'none' ? null : plain,
			synced: finalSource === 'none' ? null : synced,
			instrumental: finalSource === 'none' ? false : instrumental,
			fetchedAt
		})
		.onConflictDoUpdate({
			target: musicLyrics.trackId,
			set: {
				source: finalSource,
				plain: finalSource === 'none' ? null : plain,
				synced: finalSource === 'none' ? null : synced,
				instrumental: finalSource === 'none' ? false : instrumental,
				fetchedAt
			}
		})
		.run();

	return {
		trackId,
		source: finalSource,
		plain: finalSource === 'none' ? null : plain,
		synced: finalSource === 'none' ? null : synced,
		instrumental: finalSource === 'none' ? false : instrumental,
		fetchedAt
	};
}

async function lrclibJson(url: string): Promise<unknown | null> {
	const response = await fetch(url, {
		headers: { accept: 'application/json', 'user-agent': USER_AGENT },
		signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
	});
	if (response.status === 404) return null;
	if (!response.ok) throw new Error(`lrclib ${response.status}`);
	return await response.json().catch(() => null);
}

/** Prefer the first search hit that actually carries lyrics. */
export function pickSearchRecord(payload: unknown): LrclibRecord | null {
	if (!Array.isArray(payload)) return null;
	const records = payload.filter(
		(entry): entry is LrclibRecord => Boolean(entry) && typeof entry === 'object'
	);
	return (
		records.find(
			(entry) =>
				(typeof entry.syncedLyrics === 'string' && entry.syncedLyrics.trim().length > 0) ||
				(typeof entry.plainLyrics === 'string' && entry.plainLyrics.trim().length > 0)
		) ??
		records.find((entry) => entry.instrumental === true) ??
		null
	);
}

async function fetchFromLrclib(track: TrackIdentity): Promise<LrclibRecord | null> {
	const params = new URLSearchParams({
		artist_name: track.artistName,
		track_name: track.title
	});
	if (track.albumTitle) params.set('album_name', track.albumTitle);
	if (track.durationSec !== null && track.durationSec > 0) {
		params.set('duration', String(Math.round(track.durationSec)));
	}

	const direct = await lrclibJson(`${LRCLIB_BASE}/get?${params.toString()}`);
	if (direct && typeof direct === 'object') {
		const record = direct as LrclibRecord;
		if (
			(typeof record.syncedLyrics === 'string' && record.syncedLyrics.trim()) ||
			(typeof record.plainLyrics === 'string' && record.plainLyrics.trim()) ||
			record.instrumental === true
		) {
			return record;
		}
	}

	const searchParams = new URLSearchParams({
		track_name: track.title,
		artist_name: track.artistName
	});
	const search = await lrclibJson(`${LRCLIB_BASE}/search?${searchParams.toString()}`);
	return pickSearchRecord(search);
}

/** Lyrics for a track, from the cache or one LRCLIB lookup. */
export async function getTrackLyrics(trackId: string): Promise<LyricsOutcome> {
	const track = trackIdentity(trackId);
	if (!track) return { status: 'missing' };

	const stored = storedView(trackId);
	if (stored?.fresh) {
		const { fresh: _fresh, ...view } = stored;
		return { status: 'ok', lyrics: view };
	}

	try {
		const record = await fetchFromLrclib(track);
		return { status: 'ok', lyrics: save(trackId, 'lrclib', record) };
	} catch (error) {
		logger.warn(
			{ trackId, err: error instanceof Error ? error.message : String(error) },
			'[MusicLyrics] LRCLIB lookup failed'
		);
		if (stored) {
			const { fresh: _fresh, ...view } = stored;
			return { status: 'ok', lyrics: view };
		}
		return { status: 'unavailable', detail: 'Lyrics lookup is unavailable right now' };
	}
}
