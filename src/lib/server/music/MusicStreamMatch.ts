/**
 * Matching streamed music to an upload, before anyone plays it.
 *
 * A stream-backed track starts slowly for one of two reasons: nobody has picked
 * the upload it plays from yet, or the provider URL has expired. Picking costs
 * a search (~3.5 s) *and* a resolve (~2.5 s); a resolved URL lives only about
 * six hours, so refreshing it on a schedule would be wasted work that expires
 * before it is used. The match is the part that lasts, and the part this pass
 * does: every streamed track ends up with a remembered upload, so the first
 * play of any album costs one resolve instead of a search plus a resolve, and
 * the pick is stable rather than whatever the search ranked first that day.
 *
 * No audio is stored. Streaming stays streaming: the pass only writes the chosen
 * upload id and the (short-lived) provider URL the resolver already keeps, both
 * of which are rows in the existing tables.
 *
 * Deliberately free once it is done: a matched track causes no provider call at
 * all, so a second run over a matched library is a handful of SQLite reads.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { and, desc, eq, gte, isNotNull, isNull } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { albums, artists, tracks } from '#lib/server/db/schema.js';
import { createChildLogger } from '#lib/logging/index.js';
import type { TaskExecutionContext } from '#lib/server/tasks/TaskExecutionContext.js';
import { resolveTrackStream, STREAM_MISS_RETRY_MS } from './playback/resolver.js';
import { listStreamAlbumTracks } from './playback/warmer.js';
import { ALBUM_ART_FILE, writeAlbumAssets } from './presentation/album-assets.js';
import { MediaServerMusicIndex } from './presentation/media-server-items.js';
import { musicStrmService } from './MusicStrmService.js';

const logger = createChildLogger({ module: 'MusicStreamMatch', logDomain: 'streams' });

export interface MatchAlbumItem {
	albumId: string;
	title: string;
	artistName: string;
	tracks: number;
	matched: number;
	alreadyMatched: number;
	unresolved: number;
}

export interface MatchSummary {
	/** Stream-backed albums considered. */
	albums: number;
	/** Albums that had at least one track to match. */
	albumsTouched: number;
	/** Tracks with no local file, across the albums considered. */
	tracks: number;
	/** Tracks matched to an upload by this run (a provider call each). */
	matched: number;
	/** Tracks that already had a remembered upload - no provider call. */
	alreadyMatched: number;
	/** Tracks the provider could not match in this run. */
	unresolved: number;
	/** Tracks already known to have no match; skipped until the retry window passes. */
	unavailable: number;
	/** Streamed albums whose album art this run wrote to disk. */
	artWritten: number;
	/** Media-server track items rewritten with the library's own metadata. */
	itemsStamped: number;
	/** Track items the media server has not scanned yet. */
	itemsMissing: number;
	/** Shortcut files rewritten because the folder was missing them. */
	shortcutsRepaired: number;
	stoppedReason: 'complete' | 'album-limit';
}

export interface MatchOptions {
	/** Hard cap for one run; 0 or omitted means every stream-backed album. */
	limitAlbums?: number;
	/**
	 * Also make each album presentable to the media server (art, album artist,
	 * track titles and numbers). On by default: a streamed album that looks
	 * broken on the phone is the whole reason this pass exists.
	 */
	present?: boolean;
}

/**
 * Tracks the provider could not match inside the retry window.
 *
 * They are deliberately absent from `listStreamAlbumTracks`, so this run makes
 * no provider call for them. Counting them keeps that visible instead of
 * letting eleven unplayable tracks read as a library with nothing to do.
 */
function countUnavailableTracks(): number {
	return db
		.select({ id: tracks.id })
		.from(tracks)
		.innerJoin(albums, eq(albums.id, tracks.albumId))
		.where(
			and(
				isNotNull(albums.streamSource),
				isNull(tracks.streamVideoId),
				gte(tracks.streamMissAt, Date.now() - STREAM_MISS_RETRY_MS)
			)
		)
		.all().length;
}

export async function matchStreamedMusic(
	ctx: TaskExecutionContext | null,
	options: MatchOptions = {}
): Promise<{ summary: MatchSummary; items: MatchAlbumItem[] }> {
	const rows = db
		.select({
			albumId: albums.id,
			title: albums.title,
			artistName: artists.name,
			path: albums.path,
			year: albums.year,
			mbid: albums.mbid,
			releaseMbid: albums.releaseMbid
		})
		.from(albums)
		.innerJoin(artists, eq(artists.id, albums.artistId))
		.where(isNotNull(albums.streamSource))
		// Newest additions first: if a run is cut short, the album added
		// yesterday is more likely to be played than a back-catalogue one.
		.orderBy(desc(albums.added))
		.all();

	const limit = options.limitAlbums && options.limitAlbums > 0 ? options.limitAlbums : rows.length;

	const summary: MatchSummary = {
		albums: 0,
		albumsTouched: 0,
		tracks: 0,
		matched: 0,
		alreadyMatched: 0,
		unresolved: 0,
		unavailable: countUnavailableTracks(),
		artWritten: 0,
		itemsStamped: 0,
		itemsMissing: 0,
		shortcutsRepaired: 0,
		stoppedReason: 'complete'
	};

	// Loaded once per run, and only when an album actually needs presenting:
	// the item list is the expensive half of the presentation pass.
	const present = options.present ?? true;
	let mediaServerIndex: MediaServerMusicIndex | null = null;
	const items: MatchAlbumItem[] = [];

	for (const album of rows) {
		if (summary.albums >= limit) {
			summary.stoppedReason = 'album-limit';
			break;
		}
		summary.albums += 1;

		const albumTracks = listStreamAlbumTracks(album.albumId);
		if (albumTracks.length === 0) continue;

		const item: MatchAlbumItem = {
			albumId: album.albumId,
			title: album.title,
			artistName: album.artistName,
			tracks: albumTracks.length,
			matched: 0,
			alreadyMatched: 0,
			unresolved: 0
		};

		for (const track of albumTracks) {
			ctx?.checkCancelled();
			summary.tracks += 1;

			const remembered = db
				.select({ videoId: tracks.streamVideoId })
				.from(tracks)
				.where(eq(tracks.id, track.id))
				.get();
			if (remembered?.videoId) {
				summary.alreadyMatched += 1;
				item.alreadyMatched += 1;
				continue;
			}

			// One resolve walks the same path playback would: search, pick, remember
			// the upload, keep the URL. The next play finds all of it already there.
			const outcome = await resolveTrackStream(track.id);
			if (outcome.status === 'ok' && outcome.stream.source === 'youtube') {
				summary.matched += 1;
				item.matched += 1;
			} else {
				summary.unresolved += 1;
				item.unresolved += 1;
			}
		}

		if (present && album.path && existsSync(album.path)) {
			try {
				summary.shortcutsRepaired += await musicStrmService.repairAlbumShortcuts(album.albumId);
			} catch (error) {
				logger.warn(
					{
						albumId: album.albumId,
						err: error instanceof Error ? error.message : String(error)
					},
					'[MusicStreamMatch] Shortcut repair failed'
				);
			}
		}

		if (present) {
			mediaServerIndex ??= await MediaServerMusicIndex.load();
			if (mediaServerIndex.serverCount > 0) {
				try {
					if (
						album.path &&
						existsSync(album.path) &&
						!existsSync(join(album.path, ALBUM_ART_FILE))
					) {
						const assets = await writeAlbumAssets({
							folder: album.path,
							title: album.title,
							artist: album.artistName,
							year: album.year,
							releaseGroupMbid: album.mbid,
							releaseMbid: album.releaseMbid
						});
						if (assets.art) summary.artWritten += 1;
					}

					const stamp = await mediaServerIndex.stampAlbum(album.albumId);
					summary.itemsStamped += stamp.updated;
					summary.itemsMissing += stamp.missing;
				} catch (error) {
					logger.warn(
						{
							albumId: album.albumId,
							err: error instanceof Error ? error.message : String(error)
						},
						'[MusicStreamMatch] Media server presentation failed'
					);
				}
			}
		}

		if (item.matched > 0 || item.unresolved > 0) {
			summary.albumsTouched += 1;
			items.push(item);
			logger.info({ ...item }, '[MusicStreamMatch] Album matched');
		}
	}

	logger.info({ ...summary }, '[MusicStreamMatch] Run finished');
	return { summary, items };
}
