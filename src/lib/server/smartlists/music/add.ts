import { eq } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import {
	smartListItems,
	tracks,
	type SmartListRecord,
	type SmartListItemRecord
} from '#lib/server/db/schema.js';
import { createChildLogger } from '#lib/logging/index.js';
import { musicProfileService } from '#lib/server/music/MusicProfileService.js';
import { addAlbumFromReleaseGroup } from '#lib/server/music/add-album.js';
import { musicBrainz } from '#lib/server/music/musicbrainz.js';
import { musicSearchService } from '#lib/server/music/MusicSearchService.js';
import { musicGrabService } from '#lib/server/music/MusicGrabService.js';
import { isStudioRelease } from '#lib/server/music/release-kinds.js';
import { coreTitle } from '#lib/server/music/track-matching.js';
import type { MusicReleaseGroup } from '#lib/server/music/types.js';
import type { MusicAddScope } from '#lib/validation/schemas.js';

const logger = createChildLogger({ module: 'MusicSmartListAdd', logDomain: 'monitoring' as const });

export interface AddMusicItemOptions {
	/** Set the provenance flags: this row was added by the list's auto-add. */
	auto?: boolean;
	/** Run the indexer search after the album (or the one song) is stored. */
	search?: boolean;
	/** Song items: want only the picked track (default) or store its whole album. */
	scope?: 'track' | 'album';
}

/**
 * What one manual add covers: one wanted track (a song item's default), the
 * whole album (a song item's release group, or an album item), or every studio
 * album and EP of the item's artist. Auto-add always adds the item itself.
 */
export interface MusicScopeAddResult {
	scope: MusicAddScope;
	/** Studio albums and EPs the artist scope considered; 0 for the single-item scopes. */
	albumsFound: number;
	/** Library albums created by this call. */
	added: number;
	/** Albums already stored before this call. */
	alreadyInLibrary: number;
	failed: number;
	errors: Array<{ title?: string; mbid?: string; error: string }>;
}

function emptyScopeResult(scope: MusicAddScope): MusicScopeAddResult {
	return { scope, albumsFound: 0, added: 0, alreadyInLibrary: 0, failed: 0, errors: [] };
}

function failedScopeResult(scope: MusicAddScope, error: string): MusicScopeAddResult {
	const result = emptyScopeResult(scope);
	result.failed = 1;
	result.errors.push({ error });
	return result;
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

/**
 * Turn one list item into a library album, or a song item into its release
 * group with only that one track wanted. Idempotent: an album already stored
 * by its release-group id is linked, not re-fetched. The list's quality
 * profile is applied to a new album; an existing album keeps the profile and
 * monitoring it already had, because a list is not a statement about an album
 * the user already owns.
 */
export async function addMusicItem(
	list: SmartListRecord,
	item: SmartListItemRecord,
	options: AddMusicItemOptions = {}
): Promise<{ success: boolean; error?: string }> {
	if (item.mediaType !== 'music') return { success: false, error: 'Not a music item' };
	if (item.inLibrary) return { success: false, error: 'Item already in library' };
	if (!item.mbid) return { success: false, error: 'Item has no MusicBrainz id' };
	const isSong = item.musicItemKind === 'song';
	// A picked song is one wanted track unless the list's automation asks for the album.
	const wantOneTrack = isSong && options.scope !== 'album';
	if (wantOneTrack && !item.releaseGroupMbid) {
		return { success: false, error: 'Song item has no release-group id' };
	}
	if (!list.rootFolderId) {
		return { success: false, error: 'Smart list root folder is not configured' };
	}

	try {
		const monitored = list.autoAddMonitored ?? true;
		const qualityProfileId =
			list.scoringProfileId && musicProfileService.get(list.scoringProfileId)
				? list.scoringProfileId
				: null;
		const { albumId } = await addAlbumFromReleaseGroup({
			mbid: isSong ? (item.releaseGroupMbid as string) : item.mbid,
			rootFolderId: list.rootFolderId,
			monitored,
			qualityProfileId,
			...(wantOneTrack ? { onlyTracks: [item.title] } : {}),
			search: (options.search ?? false) && !wantOneTrack
		});

		if (options.search && wantOneTrack && monitored) {
			try {
				await searchAndGrabWantedTrack(albumId, item.title);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				logger.warn(
					{ listId: list.id, itemId: item.id, err: message },
					'[MusicSmartList] song search failed'
				);
			}
		}

		const now = new Date().toISOString();
		await db
			.update(smartListItems)
			.set({
				inLibrary: true,
				albumId,
				wasAutoAdded: options.auto ?? false,
				autoAddedAt: options.auto ? now : null,
				updatedAt: now
			})
			.where(eq(smartListItems.id, item.id))
			.run();

		return { success: true };
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		logger.warn({ listId: list.id, itemId: item.id, err: message }, '[MusicSmartList] add failed');
		return { success: false, error: message };
	}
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

/** Link every not-yet-linked item whose album was just stored or was already owned. */
async function linkItemsToAlbums(
	listId: string,
	albumByGroup: Map<string, string>,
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
				wasAutoAdded: false,
				autoAddedAt: null,
				updatedAt: now
			})
			.where(eq(smartListItems.id, row.id))
			.run();
	}
}

/**
 * Add one music item at the scope the user picked: its single track, its whole
 * album, or every studio album and EP of its artist. Unlike auto-add this does
 * not require the item to be new; a discography run skips albums the library
 * already owns and adds the rest, and leaves the owned ones' monitoring alone.
 */
export async function addMusicWithScope(
	list: SmartListRecord,
	item: SmartListItemRecord,
	scope: MusicAddScope
): Promise<MusicScopeAddResult> {
	if (item.mediaType !== 'music') return failedScopeResult(scope, 'Not a music item');
	if (!list.rootFolderId) return failedScopeResult(scope, 'Smart list root folder is not configured');

	const monitored = list.autoAddMonitored ?? true;
	const qualityProfileId =
		list.scoringProfileId && musicProfileService.get(list.scoringProfileId)
			? list.scoringProfileId
			: null;
	const rootFolderId = list.rootFolderId;
	const now = new Date().toISOString();
	const albumByGroup = new Map<string, string>();
	const result = emptyScopeResult(scope);

	async function addGroup(mbid: string, title: string, onlyTracks?: string[]): Promise<void> {
		try {
			const { albumId, created } = await addAlbumFromReleaseGroup({
				mbid,
				rootFolderId,
				monitored,
				qualityProfileId,
				...(onlyTracks ? { onlyTracks } : {}),
				search: false
			});
			albumByGroup.set(mbid, albumId);
			if (created) result.added += 1;
			else result.alreadyInLibrary += 1;
		} catch (error) {
			result.failed += 1;
			result.errors.push({
				mbid,
				title,
				error: error instanceof Error ? error.message : String(error)
			});
		}
	}

	const isSong = item.musicItemKind === 'song';

	if (scope === 'track') {
		if (!isSong) return failedScopeResult(scope, 'Only a song item can be added as one track');
		if (!item.releaseGroupMbid) return failedScopeResult(scope, 'Song item has no release-group id');
		await addGroup(item.releaseGroupMbid, item.title, [item.title]);
	} else if (scope === 'album') {
		const mbid = isSong ? item.releaseGroupMbid : item.mbid;
		if (!mbid) return failedScopeResult(scope, 'Item has no MusicBrainz id');
		await addGroup(mbid, item.title);
	} else {
		// Old rows (and ListenBrainz-only song picks) carry no artist id: the
		// release group is enough to learn whose album it is.
		let artistMbid = item.artistMbid;
		const groupMbid = isSong ? item.releaseGroupMbid : item.mbid;
		if (!artistMbid && groupMbid) {
			try {
				const group = await musicBrainz.getReleaseGroup(groupMbid);
				artistMbid = group.artist?.mbid ?? null;
			} catch (error) {
				return failedScopeResult(scope, error instanceof Error ? error.message : String(error));
			}
		}
		if (!artistMbid) return failedScopeResult(scope, 'Item has no MusicBrainz artist id');
		let groups: MusicReleaseGroup[];
		try {
			groups = await artistStudioGroups(artistMbid, item.artistName ?? '');
		} catch (error) {
			return failedScopeResult(scope, error instanceof Error ? error.message : String(error));
		}
		result.albumsFound = groups.length;
		if (groups.length === 0) {
			return failedScopeResult(scope, 'MusicBrainz lists no albums or EPs for this artist');
		}
		for (const group of groups) await addGroup(group.mbid, group.title);
	}

	if (albumByGroup.size > 0) await linkItemsToAlbums(list.id, albumByGroup, now);
	return result;
}
