import { eq } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { albums, artists } from '#lib/server/db/schema.js';
import { getLibraryEntityService } from '#lib/server/library/LibraryEntityService.js';
import { validateRootFolder } from '#lib/server/library/LibraryAddService.js';
import { musicAlbumService } from '#lib/server/music/MusicAlbumService.js';
import { addOneMusicAlbum } from '#lib/server/music/addAlbum.js';
import { matchStoredAlbum, storedAlbums } from '#lib/server/music/album-identity.js';
import { searchAddedAlbums } from '#lib/server/music/MusicAutoSearch.js';
import { musicBrainz, pickPrimaryRelease } from '#lib/server/music/musicbrainz.js';
import type { MusicRelease, MusicReleaseGroup } from '#lib/server/music/types.js';

export interface AddAlbumInput {
	/** MusicBrainz release-group id. */
	mbid: string;
	/** Writable music root folder the album is stored under. */
	rootFolderId: string;
	monitored?: boolean;
	qualityProfileId?: string | null;
	/** Run the indexer search after the album is stored. */
	search?: boolean;
	/**
	 * Track titles to want, when it is not the whole album. The release is
	 * still stored with its full tracklist; only these titles are monitored.
	 */
	onlyTracks?: string[];
	/**
	 * When the album already exists, switch monitoring on. Lists deliberately
	 * leave an owned album's monitoring alone; a request is a statement about
	 * the album, so it does.
	 */
	monitorExisting?: boolean;
}

export interface AddAlbumResult {
	albumId: string;
	/** False when the album was already stored and only linked. */
	created: boolean;
}

/**
 * The same for an album known only by its Deezer id. An album already stored,
 * by that id or by name, is monitored and searched instead of added again.
 */
export async function addAlbumFromDeezer(input: {
	deezerAlbumId: string;
	title: string;
	artistName: string;
	primaryType: string | null;
	rootFolderId: string;
}): Promise<AddAlbumResult> {
	await validateRootFolder(input.rootFolderId, 'music', { requireWritable: true });
	const existing = matchStoredAlbum(storedAlbums(), {
		deezerId: input.deezerAlbumId,
		title: input.title,
		artist: input.artistName,
		primaryType: input.primaryType
	});
	if (existing) {
		await db.update(albums).set({ monitored: true }).where(eq(albums.id, existing.id));
		await searchAddedAlbums([
			{ id: existing.id, title: existing.title, artistName: existing.artist }
		]);
		return { albumId: existing.id, created: false };
	}

	const owningLibrary = await getLibraryEntityService().resolveOwningLibraryForRootFolder(
		input.rootFolderId,
		'music'
	);
	const { albumId, created } = await addOneMusicAlbum(
		{ deezerAlbumId: input.deezerAlbumId },
		{
			libraryId: owningLibrary.id,
			rootFolderId: input.rootFolderId,
			monitored: true,
			searchOnAdd: true,
			qualityProfileId: null
		}
	);
	return { albumId, created };
}

/**
 * Turn one MusicBrainz release group into a library album, idempotently.
 *
 * This is the single owner of "add an album by release-group id": smart lists
 * and user requests both come through here, so the root-folder contract, the
 * edition pick and the optional search cannot drift between them.
 */
export async function addAlbumFromReleaseGroup(input: AddAlbumInput): Promise<AddAlbumResult> {
	await validateRootFolder(input.rootFolderId, 'music', { requireWritable: true });
	const owningLibrary = await getLibraryEntityService().resolveOwningLibraryForRootFolder(
		input.rootFolderId,
		'music'
	);
	const monitored = input.monitored ?? true;
	const qualityProfileId = input.qualityProfileId ?? null;

	const existing = await db
		.select({ id: albums.id, title: albums.title, artistName: artists.name })
		.from(albums)
		.innerJoin(artists, eq(albums.artistId, artists.id))
		.where(eq(albums.mbid, input.mbid))
		.limit(1)
		.get();

	let albumId: string;
	let title: string;
	let artistName: string;
	let created = false;

	if (existing) {
		albumId = existing.id;
		title = existing.title;
		artistName = existing.artistName ?? '';
		if (input.monitorExisting && !monitored) {
			await db.update(albums).set({ monitored: false }).where(eq(albums.id, albumId));
		} else if (input.monitorExisting) {
			await db.update(albums).set({ monitored: true }).where(eq(albums.id, albumId));
		}
		if (input.onlyTracks && input.onlyTracks.length > 0) {
			// A song want on an album that is already stored: fetch the tracklist
			// and let addAlbum apply the wanted titles to its existing rows.
			const fetched = await musicBrainz.getReleaseGroupWithTracklist(input.mbid);
			musicAlbumService.addAlbum({
				releaseGroup: fetched.group,
				release: fetched.release,
				onlyTracks: input.onlyTracks
			});
		}
	} else {
		let group: MusicReleaseGroup;
		let release: MusicRelease;
		if (input.onlyTracks && input.onlyTracks.length > 0) {
			// One release to want a track from: fetched with its tracklist so the
			// wanted titles match real track rows, the same fetch a playlist uses.
			const fetched = await musicBrainz.getReleaseGroupWithTracklist(input.mbid);
			group = fetched.group;
			release = fetched.release;
		} else {
			const found = await musicBrainz.getReleaseGroupWithReleases(input.mbid);
			const chosen = pickPrimaryRelease(found.releases);
			if (!chosen) {
				throw new Error('That release group has no editions');
			}
			group = found.group;
			release = await musicBrainz.getRelease(chosen.mbid);
		}
		const result = musicAlbumService.addAlbum({
			releaseGroup: group,
			release,
			libraryId: owningLibrary.id,
			rootFolderId: input.rootFolderId,
			monitored,
			qualityProfileId,
			onlyTracks: input.onlyTracks
		});
		albumId = result.albumId;
		title = group.title;
		artistName = group.artist?.name ?? '';
		created = true;
	}

	if (input.search) {
		await searchAddedAlbums([{ id: albumId, title, artistName }]);
	}

	return { albumId, created };
}
