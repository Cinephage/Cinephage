/**
 * A local copy of MusicBrainz for the artists in the library.
 *
 * MusicBrainz answers one request a second, so a large artist costs seconds on
 * every cold page. One gzipped row per artist and per album keeps that wait to
 * a background task, at a few dozen bytes a track.
 */
import { gunzipSync, gzipSync } from 'node:zlib';
import { eq, isNotNull, notInArray } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { artists, musicCatalogAlbums, musicCatalogArtists } from '#lib/server/db/schema.js';
import { createChildLogger } from '#lib/logging/index.js';
import type { TaskExecutionContext } from '#lib/server/tasks/TaskExecutionContext.js';
import { musicBrainz, MusicBrainzError } from './musicbrainz.js';
import type { MusicArtistDetail, MusicRelease, MusicReleaseGroup } from './types.js';

const logger = createChildLogger({ module: 'MusicCatalogCache', logDomain: 'monitoring' });

const STALE_AFTER_MS = 7 * 24 * 60 * 60 * 1000;
/** About five minutes of MusicBrainz time, so one run never holds it for long. */
const REQUESTS_PER_RUN = 300;

export interface CachedArtist {
	artist: MusicArtistDetail;
	releaseGroups: MusicReleaseGroup[];
}
export interface CachedAlbum {
	group: MusicReleaseGroup;
	release: MusicRelease;
}

const pack = (value: unknown) => gzipSync(JSON.stringify(value));
const unpack = <T>(payload: Buffer) => JSON.parse(gunzipSync(payload).toString('utf8')) as T;

function isLibraryArtist(mbid: string): boolean {
	return !!db.select({ id: artists.id }).from(artists).where(eq(artists.mbid, mbid)).get();
}

export function readArtist(mbid: string): CachedArtist | null {
	const row = db
		.select({ payload: musicCatalogArtists.payload })
		.from(musicCatalogArtists)
		.where(eq(musicCatalogArtists.mbid, mbid))
		.get();
	return row ? unpack<CachedArtist>(row.payload) : null;
}

/** Ignored for artists outside the library, which would grow without bound. */
export function writeArtist(mbid: string, entry: CachedArtist): void {
	if (!isLibraryArtist(mbid)) return;
	const values = { payload: pack(entry), fetchedAt: new Date().toISOString() };
	db.insert(musicCatalogArtists)
		.values({ mbid, ...values })
		.onConflictDoUpdate({ target: musicCatalogArtists.mbid, set: values })
		.run();
}

export function readAlbum(releaseGroupMbid: string): CachedAlbum | null {
	const row = db
		.select({ payload: musicCatalogAlbums.payload })
		.from(musicCatalogAlbums)
		.where(eq(musicCatalogAlbums.releaseGroupMbid, releaseGroupMbid))
		.get();
	return row ? unpack<CachedAlbum | null>(row.payload) : null;
}

/** Fetch one album's tracklist and keep it, if the artist is in the library. */
export async function cacheAlbum(releaseGroupMbid: string, artistMbid: string): Promise<void> {
	if (!isLibraryArtist(artistMbid)) return;
	let entry: CachedAlbum | null = null;
	try {
		entry = await musicBrainz.getReleaseGroupWithTracklist(releaseGroupMbid, { editions: 10 });
	} catch (error) {
		// No editions at all: remembered as empty, so it is not asked every run.
		if (!(error instanceof MusicBrainzError && error.status === 404)) throw error;
	}
	const values = { artistMbid, payload: pack(entry), fetchedAt: new Date().toISOString() };
	db.insert(musicCatalogAlbums)
		.values({ releaseGroupMbid, ...values })
		.onConflictDoUpdate({ target: musicCatalogAlbums.releaseGroupMbid, set: values })
		.run();
}

/**
 * Every release group, a hundred to a request. A page that fails ends the list
 * there and marks it incomplete: fine to show, not to keep.
 */
export async function allReleaseGroups(artist: { mbid: string; name: string }) {
	const releaseGroups: MusicReleaseGroup[] = [];
	let requests = 0;
	// Bounds what one artist can cost everyone else waiting on the rate gate.
	for (let page = 0; page < 10; page += 1) {
		requests += 1;
		const result = await musicBrainz
			.getArtistReleaseGroups(artist.mbid, artist, { limit: 100, offset: page * 100 })
			.catch(() => null);
		if (!result) return { releaseGroups, requests, complete: false };
		releaseGroups.push(...result.releaseGroups);
		if ((page + 1) * 100 >= result.total) break;
	}
	return { releaseGroups, requests, complete: true };
}

/** Re-read an artist's header and release list. False when MusicBrainz fell short. */
export async function refreshArtistCatalog(
	mbid: string
): Promise<{ stored: boolean; requests: number }> {
	const artist = await musicBrainz.getArtist(mbid);
	const found = await allReleaseGroups({ mbid, name: artist.name });
	if (found.complete) writeArtist(mbid, { artist, releaseGroups: found.releaseGroups });
	return { stored: found.complete, requests: found.requests + 1 };
}

/** Albums, EPs and singles get tracklists ahead of time; the rest when opened. */
function wantsTracklist(group: MusicReleaseGroup): boolean {
	return (
		group.secondaryTypes.length === 0 && ['Album', 'EP', 'Single'].includes(group.primaryType ?? '')
	);
}

/**
 * The scheduled pass: stale release lists first (never read, then oldest), then
 * whatever tracklists are still missing. Stops at the request budget and picks
 * up there next run.
 */
export async function refreshMusicCatalog(
	ctx: TaskExecutionContext | null,
	budget = REQUESTS_PER_RUN
): Promise<{ artists: number; albums: number; failed: number }> {
	const summary = { artists: 0, albums: 0, failed: 0 };
	const mbids = db
		.select({ mbid: artists.mbid })
		.from(artists)
		.where(isNotNull(artists.mbid))
		.all()
		.flatMap((row) => (row.mbid ? [row.mbid] : []));

	// Removed artists take their copy with them.
	db.delete(musicCatalogArtists).where(notInArray(musicCatalogArtists.mbid, mbids)).run();
	db.delete(musicCatalogAlbums).where(notInArray(musicCatalogAlbums.artistMbid, mbids)).run();

	const fetchedAt = new Map(
		db
			.select({ mbid: musicCatalogArtists.mbid, at: musicCatalogArtists.fetchedAt })
			.from(musicCatalogArtists)
			.all()
			.map((row) => [row.mbid, row.at])
	);
	const staleBefore = new Date(Date.now() - STALE_AFTER_MS).toISOString();
	const stale = mbids
		.filter((mbid) => (fetchedAt.get(mbid) ?? '') < staleBefore)
		.sort((a, b) => (fetchedAt.get(a) ?? '').localeCompare(fetchedAt.get(b) ?? ''));

	let spent = 0;
	let failuresInARow = 0;
	// Three failures running means MusicBrainz is down; the next run can try.
	const stop = () => spent >= budget || failuresInARow >= 3;
	const attempt = async (work: () => Promise<boolean>) => {
		ctx?.checkCancelled();
		const worked = await work().catch((error) => {
			spent += 1;
			logger.warn(
				{ err: error instanceof Error ? error.message : String(error) },
				'[MusicCatalog] refresh request failed'
			);
			return false;
		});
		failuresInARow = worked ? 0 : failuresInARow + 1;
		if (!worked) summary.failed += 1;
		return worked;
	};

	for (const mbid of stale) {
		if (stop()) break;
		const worked = await attempt(async () => {
			const result = await refreshArtistCatalog(mbid);
			spent += result.requests;
			return result.stored;
		});
		if (worked) summary.artists += 1;
	}

	const cached = new Set(
		db
			.select({ id: musicCatalogAlbums.releaseGroupMbid })
			.from(musicCatalogAlbums)
			.all()
			.map((row) => row.id)
	);
	for (const mbid of mbids) {
		if (stop()) break;
		for (const group of readArtist(mbid)?.releaseGroups ?? []) {
			if (stop()) break;
			if (!wantsTracklist(group) || cached.has(group.mbid)) continue;
			const worked = await attempt(async () => {
				await cacheAlbum(group.mbid, mbid);
				spent += 1;
				return true;
			});
			if (worked) summary.albums += 1;
		}
	}

	return summary;
}
