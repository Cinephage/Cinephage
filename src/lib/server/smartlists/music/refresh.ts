import { and, asc, count, eq, inArray, isNotNull, lt, sql } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import {
	albums,
	artists,
	smartListItems,
	smartListRefreshHistory,
	smartLists,
	tracks,
	type SmartListRecord
} from '#lib/server/db/schema.js';
import { deezer } from '#lib/server/catalog/deezerApi.js';
import { createChildLogger } from '#lib/logging/index.js';
import { fillMissingAlbums } from '#lib/server/music/playlists/albums.js';
import { resolvePlaylistTracks } from '#lib/server/music/playlists/resolve.js';
import { resolveSource } from '#lib/server/music/playlists/sources/index.js';
import { musicBrainz } from '#lib/server/music/musicbrainz.js';
import { getPersonalListPreview } from '#lib/server/music/personal-list.js';
import type { RefreshResult } from '../types.js';
import { autoAddLimitFor } from '../auto-add-limit.js';
import { addMusicItems } from './add.js';
import {
	musicListConfig,
	musicListConfigError,
	type MusicListCandidate,
	type MusicListConfig
} from './types.js';
import { releaseGroupCoverUrl } from '#lib/music/cover-art.js';

const logger = createChildLogger({
	module: 'MusicSmartListRefresh',
	logDomain: 'monitoring' as const
});

/** Albums per refresh is bounded; a list is a shelf, not the whole catalogue. */
const MAX_ALBUMS = 200;

/**
 * One refresh per list at a time. The create flow starts a background refresh
 * and the detail page offers Refresh now; without this, the second run races
 * the first on the same rows and loses on the per-list unique index.
 */
const inFlight = new Set<string>();

async function resolvePlaylistCandidates(
	config: MusicListConfig
): Promise<{ candidates: MusicListCandidate[]; failed: number }> {
	if (!config.url) throw new Error('A playlist list needs a playlist URL');
	const { source, url } = resolveSource(config.url);
	const page = await source.fetchPlaylist(url, { limit: config.trackLimit });
	// Same discovery the paste path does: a list of songs becomes a list of
	// albums before MusicBrainz is asked anything, so a refresh costs one
	// request per album instead of one per track.
	const enriched = await fillMissingAlbums(page.tracks, deezer);
	const { candidates, unmatched } = await resolvePlaylistTracks(enriched.tracks);
	return {
		failed: unmatched.length,
		candidates: candidates.map((candidate) => ({
			mbid: candidate.releaseGroupMbid,
			title: candidate.title,
			artistName: candidate.artistName,
			artistMbid: candidate.artistMbid || null,
			year: candidate.year,
			primaryType: candidate.primaryType,
			trackCount: null,
			coverUrl: releaseGroupCoverUrl(candidate.releaseGroupMbid)
		}))
	};
}

/**
 * New releases by the artists already monitored. One MusicBrainz browse page
 * per artist (100 groups), then the date/type window is applied locally; the
 * client's rate gate serialises the requests.
 */
async function resolveNewReleaseCandidates(config: MusicListConfig): Promise<MusicListCandidate[]> {
	const since = new Date(Date.now() - config.lookbackDays * 24 * 60 * 60 * 1000)
		.toISOString()
		.slice(0, 10);

	const monitored = await db
		.select({ id: artists.id, name: artists.name, mbid: artists.mbid })
		.from(artists)
		.where(and(eq(artists.monitored, true), isNotNull(artists.mbid)))
		// A random sample, so a large watched list rotates across refreshes
		// instead of starving the artists after the first N alphabetically.
		.orderBy(sql`RANDOM()`)
		.limit(config.artistLimit)
		.all();

	const found = new Map<string, { candidate: MusicListCandidate; date: string }>();
	for (const artist of monitored) {
		if (!artist.mbid) continue;
		try {
			const { releaseGroups } = await musicBrainz.getArtistReleaseGroups(
				artist.mbid,
				{ mbid: artist.mbid, name: artist.name },
				{ limit: 100 }
			);
			for (const group of releaseGroups) {
				if (!group.firstReleaseDate || group.firstReleaseDate < since) continue;
				if (!config.releaseTypes.includes(group.primaryType ?? 'Album')) continue;
				if (found.has(group.mbid)) continue;
				found.set(group.mbid, {
					date: group.firstReleaseDate,
					candidate: {
						mbid: group.mbid,
						title: group.title,
						artistName: group.artist.name,
						artistMbid: group.artist.mbid || null,
						year: group.year ?? null,
						primaryType: group.primaryType ?? null,
						trackCount: null,
						coverUrl: releaseGroupCoverUrl(group.mbid)
					}
				});
			}
		} catch (error) {
			logger.warn(
				{ listId: 'new-releases', artist: artist.name, err: String(error) },
				'[MusicSmartList] artist browse failed'
			);
		}
	}

	return [...found.values()]
		.sort((a, b) => b.date.localeCompare(a.date))
		.map((entry) => entry.candidate);
}

/**
 * Items from the list owner's own listening. Reuses the personal-list engine:
 * record-level co-listening seeds songs, the owner's top artists seed unowned
 * albums, and the same owned checks keep out anything already in the library.
 * A song's list identity is its recording id and it carries the release group
 * alongside; an album's identity is its release group.
 */
async function resolveListeningCandidates(
	list: SmartListRecord,
	config: MusicListConfig
): Promise<MusicListCandidate[]> {
	if (!list.userId) throw new Error('A listening list needs an owner');
	const preview = await getPersonalListPreview(list.userId, {
		recentShare: config.recentShare,
		songLimit: config.songLimit,
		albumLimit: config.albumLimit
	});
	if (preview.coldStart) return [];

	const songs: MusicListCandidate[] = preview.songs.map((song) => ({
		mbid: song.recordingMbid,
		kind: 'song',
		releaseGroupMbid: song.releaseGroupMbid,
		title: song.title,
		artistName: song.artistName,
		artistMbid: song.artistMbid ?? null,
		year: song.year,
		primaryType: null,
		trackCount: null,
		coverUrl: releaseGroupCoverUrl(song.releaseGroupMbid),
		reason: song.reason
	}));
	// A song already covers its album; do not list the same release twice.
	const songReleaseGroups = new Set(songs.map((song) => song.releaseGroupMbid));
	const albums: MusicListCandidate[] = preview.albums
		.filter((album) => !songReleaseGroups.has(album.releaseGroupMbid))
		.map((album) => ({
			mbid: album.releaseGroupMbid,
			kind: 'album',
			title: album.title,
			artistName: album.artistName,
			artistMbid: album.artistMbid ?? null,
			year: album.year,
			primaryType: album.primaryType,
			trackCount: null,
			coverUrl: album.coverUrl,
			reason: album.reason
		}));

	return [...albums, ...songs];
}

/** Upsert candidates by identity; source items that vanished go to 9999. */
async function upsertCandidates(
	list: SmartListRecord,
	candidates: MusicListCandidate[]
): Promise<{ itemsNew: number; itemsRemoved: number }> {
	const now = new Date().toISOString();
	const existing = await db
		.select()
		.from(smartListItems)
		.where(eq(smartListItems.smartListId, list.id))
		.all();
	const keyOf = (row: { mbid: string | null; musicItemKind: string | null }): string | null =>
		row.mbid ? `${row.musicItemKind === 'song' ? 'song' : 'album'}:${row.mbid}` : null;
	const byKey = new Map(
		existing
			.map((item) => [keyOf(item), item] as const)
			.filter((entry): entry is readonly [string, (typeof existing)[number]] => entry[0] !== null)
	);

	const albumMbids = candidates
		.filter((candidate) => (candidate.kind ?? 'album') === 'album')
		.map((candidate) => candidate.mbid);
	const albumRows =
		albumMbids.length > 0
			? await db
					.select({ id: albums.id, mbid: albums.mbid })
					.from(albums)
					.where(inArray(albums.mbid, albumMbids))
					.all()
			: [];
	const albumByMbid = new Map(
		albumRows.filter((row) => row.mbid).map((row) => [row.mbid as string, row.id])
	);

	const songMbids = candidates
		.filter((candidate) => candidate.kind === 'song')
		.map((candidate) => candidate.mbid);
	const songRows =
		songMbids.length > 0
			? await db
					.select({ recordingMbid: tracks.recordingMbid, albumId: tracks.albumId })
					.from(tracks)
					.where(inArray(tracks.recordingMbid, songMbids))
					.all()
			: [];
	const albumByRecording = new Map(
		songRows
			.filter((row) => row.recordingMbid)
			.map((row) => [row.recordingMbid as string, row.albumId])
	);

	let itemsNew = 0;
	const seen = new Set<string>();

	for (const [index, candidate] of candidates.entries()) {
		const kind = candidate.kind ?? 'album';
		const key = `${kind}:${candidate.mbid}`;
		seen.add(key);

		// An album is in the library when its release group is stored. A song is
		// only in the library when that recording is stored; the album shell
		// alone does not satisfy a song want.
		const albumId =
			kind === 'song'
				? (albumByRecording.get(candidate.mbid) ?? null)
				: (albumByMbid.get(candidate.mbid) ?? null);
		const fields = {
			title: candidate.title,
			artistName: candidate.artistName,
			artistMbid: candidate.artistMbid,
			year: candidate.year,
			primaryType: candidate.primaryType,
			coverUrl: candidate.coverUrl,
			trackCount: candidate.trackCount,
			musicItemKind: kind,
			releaseGroupMbid: kind === 'song' ? (candidate.releaseGroupMbid ?? null) : null,
			overview: candidate.reason ?? null,
			albumId,
			inLibrary: Boolean(albumId)
		};
		const row = byKey.get(key);

		if (row) {
			await db
				.update(smartListItems)
				.set({ ...fields, position: index, lastSeenAt: now, updatedAt: now })
				.where(eq(smartListItems.id, row.id))
				.run();
			continue;
		}

		itemsNew += 1;
		await db
			.insert(smartListItems)
			.values({
				smartListId: list.id,
				mediaType: 'music',
				tmdbId: null,
				mbid: candidate.mbid,
				...fields,
				position: index,
				firstSeenAt: now,
				lastSeenAt: now,
				updatedAt: now
			})
			.run();
	}

	let itemsRemoved = 0;
	for (const row of existing) {
		const key = keyOf(row);
		if (key && !seen.has(key) && row.position !== 9999) {
			itemsRemoved += 1;
			await db
				.update(smartListItems)
				.set({ position: 9999, updatedAt: now })
				.where(eq(smartListItems.id, row.id))
				.run();
		}
	}

	return { itemsNew, itemsRemoved };
}

async function autoAddItems(list: SmartListRecord): Promise<{
	albumsAdded: number;
	tracksAdded: number;
	tracksDeferred: number;
}> {
	if (list.autoAddBehavior === 'disabled' || !list.rootFolderId) {
		return { albumsAdded: 0, tracksAdded: 0, tracksDeferred: 0 };
	}

	// The whole eligible set is handed over; the track limit inside addMusicItems
	// caps single-track wants only, while albums and discographies bypass it.
	const eligible = await db
		.select()
		.from(smartListItems)
		.where(
			and(
				eq(smartListItems.smartListId, list.id),
				eq(smartListItems.inLibrary, false),
				eq(smartListItems.isExcluded, false),
				lt(smartListItems.position, 9999)
			)
		)
		.orderBy(asc(smartListItems.position))
		.all();

	const summary = await addMusicItems(
		list,
		eligible.map((item) => ({ item })),
		{
			auto: true,
			search: list.autoAddBehavior === 'add_and_search' && (list.autoAddMonitored ?? true),
			trackLimit: autoAddLimitFor(list)
		}
	);
	return {
		albumsAdded: summary.added,
		tracksAdded: summary.tracksAdded,
		tracksDeferred: summary.tracksDeferred
	};
}

/**
 * Refresh one music list. The list-level controls are the same as video; the
 * source is a playlist or the monitored artists' new releases, and every item
 * is an album (MusicBrainz release group).
 */
async function runMusicListRefresh(
	list: SmartListRecord,
	refreshType: 'automatic' | 'manual'
): Promise<RefreshResult> {
	const startTime = Date.now();
	const [historyEntry] = await db
		.insert(smartListRefreshHistory)
		.values({
			smartListId: list.id,
			refreshType,
			status: 'running',
			startedAt: new Date().toISOString()
		})
		.returning();

	try {
		const configError = musicListConfigError(list);
		if (configError) throw new Error(configError);

		const config = musicListConfig(list);
		const resolved =
			config.source === 'playlist'
				? await resolvePlaylistCandidates(config)
				: config.source === 'user-listening'
					? { candidates: await resolveListeningCandidates(list, config), failed: 0 }
					: { candidates: await resolveNewReleaseCandidates(config), failed: 0 };
		const candidates = resolved.candidates.slice(0, Math.min(list.itemLimit ?? 100, MAX_ALBUMS));

		const { itemsNew, itemsRemoved } = await upsertCandidates(list, candidates);
		const autoAdded = await autoAddItems(list);
		const itemsAutoAdded = autoAdded.albumsAdded + autoAdded.tracksAdded;

		const activeCount =
			(
				await db
					.select({ value: count() })
					.from(smartListItems)
					.where(and(eq(smartListItems.smartListId, list.id), lt(smartListItems.position, 9999)))
					.get()
			)?.value ?? 0;
		const inLibraryCount =
			(
				await db
					.select({ value: count() })
					.from(smartListItems)
					.where(
						and(
							eq(smartListItems.smartListId, list.id),
							eq(smartListItems.inLibrary, true),
							lt(smartListItems.position, 9999)
						)
					)
					.get()
			)?.value ?? 0;

		const completedAt = new Date().toISOString();
		const durationMs = Date.now() - startTime;

		await db
			.update(smartLists)
			.set({
				lastRefreshTime: completedAt,
				lastRefreshStatus: 'success',
				lastRefreshError: null,
				nextRefreshTime: new Date(
					Date.now() + list.refreshIntervalHours * 60 * 60 * 1000
				).toISOString(),
				cachedItemCount: activeCount,
				itemsInLibrary: inLibraryCount,
				itemsAutoAdded: (list.itemsAutoAdded ?? 0) + itemsAutoAdded,
				updatedAt: completedAt
			})
			.where(eq(smartLists.id, list.id))
			.run();

		await db
			.update(smartListRefreshHistory)
			.set({
				status: 'success',
				itemsFound: candidates.length,
				itemsNew,
				itemsRemoved,
				itemsAutoAdded,
				albumsAutoAdded: autoAdded.albumsAdded,
				tracksAutoAdded: autoAdded.tracksAdded,
				itemsFailed: resolved.failed,
				completedAt,
				durationMs
			})
			.where(eq(smartListRefreshHistory.id, historyEntry.id))
			.run();

		logger.info(
			{
				listId: list.id,
				source: config.source,
				itemsFound: candidates.length,
				itemsNew,
				itemsRemoved,
				itemsAutoAdded,
				albumsAutoAdded: autoAdded.albumsAdded,
				tracksAutoAdded: autoAdded.tracksAdded,
				tracksDeferred: autoAdded.tracksDeferred,
				durationMs
			},
			'[MusicSmartList] refresh completed'
		);

		return {
			smartListId: list.id,
			status: 'success',
			itemsFound: candidates.length,
			itemsNew,
			itemsRemoved,
			itemsAutoAdded,
			albumsAutoAdded: autoAdded.albumsAdded,
			tracksAutoAdded: autoAdded.tracksAdded,
			itemsFailed: resolved.failed,
			durationMs
		};
	} catch (error) {
		const errorMessage = error instanceof Error ? error.message : String(error);
		const durationMs = Date.now() - startTime;

		await db
			.update(smartLists)
			.set({
				lastRefreshStatus: 'failed',
				lastRefreshError: errorMessage,
				updatedAt: new Date().toISOString()
			})
			.where(eq(smartLists.id, list.id))
			.run();

		await db
			.update(smartListRefreshHistory)
			.set({
				status: 'failed',
				errorMessage,
				completedAt: new Date().toISOString(),
				durationMs
			})
			.where(eq(smartListRefreshHistory.id, historyEntry.id))
			.run();

		logger.error({ listId: list.id, err: errorMessage }, '[MusicSmartList] refresh failed');
		return {
			smartListId: list.id,
			status: 'failed',
			itemsFound: 0,
			itemsNew: 0,
			itemsRemoved: 0,
			itemsAutoAdded: 0,
			itemsFailed: 0,
			durationMs,
			errorMessage
		};
	}
}

export async function refreshMusicList(
	list: SmartListRecord,
	refreshType: 'automatic' | 'manual'
): Promise<RefreshResult> {
	if (inFlight.has(list.id)) {
		return {
			smartListId: list.id,
			status: 'running',
			itemsFound: 0,
			itemsNew: 0,
			itemsRemoved: 0,
			itemsAutoAdded: 0,
			itemsFailed: 0,
			durationMs: 0,
			errorMessage: 'A refresh is already running for this list'
		};
	}

	inFlight.add(list.id);
	try {
		return await runMusicListRefresh(list, refreshType);
	} finally {
		inFlight.delete(list.id);
	}
}
