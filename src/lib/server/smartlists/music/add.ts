import { eq } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import {
	albums,
	artists,
	smartListItems,
	tracks,
	type SmartListRecord,
	type SmartListItemRecord
} from '#lib/server/db/schema.js';
import { createChildLogger } from '#lib/logging/index.js';
import { musicProfileService } from '#lib/server/music/MusicProfileService.js';
import { addAlbumFromReleaseGroup } from '#lib/server/music/add-album.js';
import { musicBrainz } from '#lib/server/music/musicbrainz.js';
import { searchAddedAlbums } from '#lib/server/music/MusicAutoSearch.js';
import { musicSearchService } from '#lib/server/music/MusicSearchService.js';
import { musicGrabService } from '#lib/server/music/MusicGrabService.js';
import { isStudioRelease } from '#lib/server/music/release-kinds.js';
import { coreTitle } from '#lib/server/music/track-matching.js';
import type { MusicReleaseGroup } from '#lib/server/music/types.js';
import { musicAddScopeOf, type MusicAddScope } from './types.js';

const logger = createChildLogger({ module: 'MusicSmartListAdd', logDomain: 'monitoring' as const });

export interface MusicAddOptions {
	/** Rows linked by this call were added by automation (wasAutoAdded flags). */
	auto?: boolean;
	/** Kick off searches for what landed: indexers for new albums, indexers + Soulseek for wanted tracks. */
	search?: boolean;
	/** Cap on single-track wants this call may add. Albums and discographies bypass it. Omit = uncapped. */
	trackLimit?: number;
}

/** One list item to add, with the manual override when the chooser picked a scope. */
export interface MusicAddEntry {
	item: SmartListItemRecord;
	/** Absent = the list's own add scope. */
	scope?: MusicAddScope;
}

export interface MusicAddSummary {
	/** Studio albums and EPs the artist scope read from MusicBrainz; 0 when no discography ran. */
	albumsFound: number;
	/** Albums newly created in the library. */
	added: number;
	/** Albums already stored before this call, linked rather than created. */
	alreadyInLibrary: number;
	/** Single-track wants added under the track scope. */
	tracksAdded: number;
	/** Song picks left for a later refresh because the track limit was reached. */
	tracksDeferred: number;
	failed: number;
	errors: Array<{ itemId?: string; title?: string; mbid?: string; error: string }>;
}

function emptySummary(): MusicAddSummary {
	return {
		albumsFound: 0,
		added: 0,
		alreadyInLibrary: 0,
		tracksAdded: 0,
		tracksDeferred: 0,
		failed: 0,
		errors: []
	};
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/**
 * After a song item's release group is stored and its one track is monitored,
 * ask the indexers and Soulseek for that track and grab the best accepted
 * candidate. Album items search through the album path instead; a song must
 * not drag the whole release down. Failures are logged and left to the sweep.
 */
async function searchAndGrabWantedTrack(albumId: string, title: string): Promise<void> {
	const rows = await db
		.select({ id: tracks.id, title: tracks.title })
		.from(tracks)
		.where(eq(tracks.albumId, albumId))
		.all();
	const wanted = coreTitle(title);
	const track = rows.find((row) => coreTitle(row.title) === wanted);
	if (!track) return;

	const search = await musicSearchService.searchForTrack(track.id, { soulseek: true });
	const candidate = search.candidates.find(
		(entry) => entry.accepted !== false && Boolean(entry.guid)
	);
	if (!candidate) return;
	await musicGrabService.grabAlbum(albumId, {
		trackId: track.id,
		candidate,
		isAutomatic: true
	});
}

/** Run the album search for a newly created album; owned albums are never re-searched. */
async function searchNewAlbum(albumId: string): Promise<void> {
	const row = await db
		.select({ id: albums.id, title: albums.title, artistName: artists.name })
		.from(albums)
		.innerJoin(artists, eq(albums.artistId, artists.id))
		.where(eq(albums.id, albumId))
		.get();
	if (!row) return;
	await searchAddedAlbums([{ id: row.id, title: row.title, artistName: row.artistName ?? '' }]);
}

/** Every studio album and EP the artist owns, from the paged MusicBrainz browse. */
async function artistStudioGroups(
	artistMbid: string,
	artistName: string
): Promise<MusicReleaseGroup[]> {
	const artist = { mbid: artistMbid, name: artistName };
	const groups: MusicReleaseGroup[] = [];
	const seen: string[] = [];
	const pageSize = 100;
	for (let offset = 0; offset < 1000; offset += pageSize) {
		const page = await musicBrainz.getArtistReleaseGroups(artistMbid, artist, {
			limit: pageSize,
			offset
		});
		for (const group of page.releaseGroups) {
			if (!group.mbid || seen.includes(group.mbid)) continue;
			seen.push(group.mbid);
			if (isStudioRelease(group)) groups.push(group);
		}
		if (page.releaseGroups.length < pageSize || seen.length >= page.total) break;
	}
	return groups;
}

/** Link every not-yet-linked item whose album this call stored or found already owned. */
async function linkItemsToAlbums(
	listId: string,
	albumByGroup: Map<string, string>,
	auto: boolean,
	now: string
): Promise<void> {
	const rows = await db
		.select({
			id: smartListItems.id,
			inLibrary: smartListItems.inLibrary,
			musicItemKind: smartListItems.musicItemKind,
			mbid: smartListItems.mbid,
			releaseGroupMbid: smartListItems.releaseGroupMbid
		})
		.from(smartListItems)
		.where(eq(smartListItems.smartListId, listId))
		.all();

	for (const row of rows) {
		if (row.inLibrary) continue;
		const groupMbid = row.musicItemKind === 'song' ? row.releaseGroupMbid : row.mbid;
		const albumId = groupMbid ? albumByGroup.get(groupMbid) : undefined;
		if (!albumId) continue;
		await db
			.update(smartListItems)
			.set({
				inLibrary: true,
				albumId,
				wasAutoAdded: auto,
				autoAddedAt: auto ? now : null,
				updatedAt: now
			})
			.where(eq(smartListItems.id, row.id))
			.run();
	}
}

/**
 * The one music add path for smart lists. Applies an item's manual scope
 * override or the list's own add scope to each entry: a single wanted track,
 * the whole release, or the artist's studio albums and EPs. Albums already
 * stored by release-group id are linked, not re-fetched, and keep the profile
 * and monitoring they already had. The track limit caps only single-track
 * wants; albums and discographies bypass it. Items linked by this call get
 * the automation provenance flags when `auto` is set.
 */
export async function addMusicItems(
	list: SmartListRecord,
	entries: MusicAddEntry[],
	options: MusicAddOptions = {}
): Promise<MusicAddSummary> {
	const summary = emptySummary();
	if (entries.length === 0) return summary;
	if (!list.rootFolderId) {
		summary.failed = 1;
		summary.errors.push({ error: 'Smart list root folder is not configured' });
		return summary;
	}

	const listScope = musicAddScopeOf(list);
	const rootFolderId = list.rootFolderId;
	const monitored = list.autoAddMonitored ?? true;
	const qualityProfileId =
		list.scoringProfileId && musicProfileService.get(list.scoringProfileId)
			? list.scoringProfileId
			: null;
	const now = new Date().toISOString();
	const albumByGroup = new Map<string, string>();
	/** Artists whose discography this call already applied (later picks reuse it). */
	const processedArtists: string[] = [];
	let tracksConsumed = 0;

	async function addAlbumRelease(mbid: string, title: string): Promise<void> {
		try {
			const { albumId, created } = await addAlbumFromReleaseGroup({
				mbid,
				rootFolderId,
				monitored,
				qualityProfileId,
				search: false
			});
			albumByGroup.set(mbid, albumId);
			if (created) {
				summary.added += 1;
				if (options.search) {
					try {
						await searchNewAlbum(albumId);
					} catch (error) {
						logger.warn(
							{ listId: list.id, albumId, err: messageOf(error) },
							'[MusicSmartList] album search failed'
						);
					}
				}
			} else {
				summary.alreadyInLibrary += 1;
			}
		} catch (error) {
			summary.failed += 1;
			summary.errors.push({ mbid, title, error: messageOf(error) });
		}
	}

	for (const entry of entries) {
		const item = entry.item;
		if (item.mediaType !== 'music') {
			summary.failed += 1;
			summary.errors.push({ itemId: item.id, title: item.title, error: 'Not a music item' });
			continue;
		}
		const isSong = item.musicItemKind === 'song';
		if (entry.scope === 'track' && !isSong) {
			summary.failed += 1;
			summary.errors.push({
				itemId: item.id,
				title: item.title,
				error: 'Only a song item can be added as one track'
			});
			continue;
		}
		const requestedScope = entry.scope ?? listScope;
		// A list-level track scope on an album pick means the album itself:
		// there is no smaller unit than the release the item names.
		const scope: MusicAddScope = isSong
			? requestedScope
			: requestedScope === 'track'
				? 'album'
				: requestedScope;
		const groupMbid = isSong ? item.releaseGroupMbid : item.mbid;

		if (scope === 'track') {
			if (!groupMbid) {
				summary.failed += 1;
				summary.errors.push({
					itemId: item.id,
					title: item.title,
					error: 'Song item has no release-group id'
				});
				continue;
			}
			if (options.trackLimit !== undefined && tracksConsumed >= options.trackLimit) {
				summary.tracksDeferred += 1;
				continue;
			}
			try {
				const { albumId, created } = await addAlbumFromReleaseGroup({
					mbid: groupMbid,
					rootFolderId,
					monitored,
					qualityProfileId,
					onlyTracks: [item.title],
					search: false
				});
				albumByGroup.set(groupMbid, albumId);
				if (created) summary.added += 1;
				else summary.alreadyInLibrary += 1;
				summary.tracksAdded += 1;
				tracksConsumed += 1;
				if (options.search && monitored) {
					try {
						await searchAndGrabWantedTrack(albumId, item.title);
					} catch (error) {
						logger.warn(
							{ listId: list.id, itemId: item.id, err: messageOf(error) },
							'[MusicSmartList] song search failed'
						);
					}
				}
			} catch (error) {
				summary.failed += 1;
				summary.errors.push({
					itemId: item.id,
					title: item.title,
					mbid: groupMbid,
					error: messageOf(error)
				});
			}
			continue;
		}

		if (scope === 'album') {
			if (!groupMbid) {
				summary.failed += 1;
				summary.errors.push({
					itemId: item.id,
					title: item.title,
					error: 'Item has no MusicBrainz id'
				});
				continue;
			}
			await addAlbumRelease(groupMbid, item.title);
			continue;
		}

		// Artist discography: every pick resolves to the artist's studio albums and EPs.
		let artistMbid = item.artistMbid;
		if (!artistMbid && groupMbid) {
			try {
				const group = await musicBrainz.getReleaseGroup(groupMbid);
				artistMbid = group.artist?.mbid ?? null;
			} catch (error) {
				summary.failed += 1;
				summary.errors.push({
					itemId: item.id,
					title: item.title,
					mbid: groupMbid,
					error: messageOf(error)
				});
				continue;
			}
		}
		if (!artistMbid) {
			summary.failed += 1;
			summary.errors.push({
				itemId: item.id,
				title: item.title,
				error: 'Item has no MusicBrainz artist id'
			});
			continue;
		}

		// A second pick by the same artist reuses the albums handled for the first one.
		if (processedArtists.includes(artistMbid)) continue;
		let groups: MusicReleaseGroup[];
		try {
			groups = await artistStudioGroups(artistMbid, item.artistName ?? '');
		} catch (error) {
			summary.failed += 1;
			summary.errors.push({
				itemId: item.id,
				title: item.title,
				mbid: artistMbid,
				error: messageOf(error)
			});
			continue;
		}
		summary.albumsFound += groups.length;
		if (groups.length === 0) {
			summary.failed += 1;
			summary.errors.push({
				itemId: item.id,
				title: item.title,
				mbid: artistMbid,
				error: 'MusicBrainz lists no albums or EPs for this artist'
			});
			continue;
		}
		processedArtists.push(artistMbid);
		for (const group of groups) await addAlbumRelease(group.mbid, group.title);
	}

	if (albumByGroup.size > 0) {
		await linkItemsToAlbums(list.id, albumByGroup, options.auto ?? false, now);
	}
	return summary;
}

/** Convenience for callers that add a single item (default bulk add). */
export async function addMusicItem(
	list: SmartListRecord,
	item: SmartListItemRecord,
	options: MusicAddOptions = {}
): Promise<{ success: boolean; error?: string }> {
	const summary = await addMusicItems(list, [{ item }], options);
	if (summary.failed > 0) {
		return { success: false, error: summary.errors[0]?.error ?? 'Add failed' };
	}
	return { success: true };
}

/** Manual chooser: one item at an explicit scope, budget not applied. */
export async function addMusicWithScope(
	list: SmartListRecord,
	item: SmartListItemRecord,
	scope: MusicAddScope
): Promise<MusicAddSummary> {
	return addMusicItems(list, [{ item, scope }]);
}
