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
import { musicSearchService } from '#lib/server/music/MusicSearchService.js';
import { musicGrabService } from '#lib/server/music/MusicGrabService.js';
import { coreTitle } from '#lib/server/music/track-matching.js';

const logger = createChildLogger({ module: 'MusicSmartListAdd', logDomain: 'monitoring' as const });

export interface AddMusicItemOptions {
	/** Set the provenance flags: this row was added by the list's auto-add. */
	auto?: boolean;
	/** Run the indexer search after the album (or the one song) is stored. */
	search?: boolean;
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
	if (isSong && !item.releaseGroupMbid) {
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
			...(isSong ? { onlyTracks: [item.title] } : {}),
			search: (options.search ?? false) && !isSong
		});

		if (options.search && isSong && monitored) {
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
