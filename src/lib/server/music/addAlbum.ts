/**
 * The one-album add, shared by the single and bulk add routes.
 *
 * Two references, same rule: the edition and its tracklist (MusicBrainz) or
 * the catalog's own album and tracklist (Deezer) are fetched here rather than
 * trusted from the client, so a stale or hand-edited search result cannot
 * write a tracklist. Idempotent: re-adding an album returns the existing row
 * with `created: false`.
 */
import { queueArtistLink } from './artist-link.js';
import { musicAlbumService } from './MusicAlbumService.js';
import { musicBrainz } from './musicbrainz.js';
import { getCachedRelease, setCachedRelease } from './playlists/cache.js';
import { catalogAlbum } from './deezerCatalogAlbum.js';
import { searchAddedAlbums } from './MusicAutoSearch.js';
import { getLibraryEntityService } from '#lib/server/library/LibraryEntityService.js';
import type { MusicRelease, MusicReleaseGroup } from './types.js';

export class AddAlbumValidationError extends Error {
	readonly status = 400;
}

export interface AddOneAlbumRef {
	releaseGroupMbid?: string;
	/** A specific edition; only with releaseGroupMbid. */
	releaseMbid?: string | null;
	deezerAlbumId?: string;
}

export interface AddOneAlbumOptions {
	libraryId: string | null;
	rootFolderId: string | null;
	monitored?: boolean;
	searchOnAdd: boolean;
	qualityProfileId: string | null;
}

export interface AddOneAlbumResult {
	albumId: string;
	created: boolean;
	album: ReturnType<typeof musicAlbumService.getAlbum>;
}

export class UnknownMusicLibraryError extends Error {
	readonly status = 400;
}

/**
 * A single album add without a library goes to the default music library,
 * with that library's default root folder - otherwise it is stored with no
 * home and never shows up in a library view. A bulk add resolves this once
 * for the whole batch rather than once per item.
 */
export async function resolveMusicLibraryTarget(
	libraryId: string | null,
	rootFolderId: string | null
): Promise<{ libraryId: string | null; rootFolderId: string | null }> {
	if (libraryId) {
		const musicLibraries = await getLibraryEntityService().listLibraries({ mediaType: 'music' });
		if (!musicLibraries.some((library) => library.id === libraryId)) {
			throw new UnknownMusicLibraryError('That library does not hold music');
		}
		return { libraryId, rootFolderId };
	}

	const musicLibraries = await getLibraryEntityService().listLibraries({ mediaType: 'music' });
	const target = musicLibraries.find((library) => library.isDefault) ?? musicLibraries[0] ?? null;
	return {
		libraryId: target?.id ?? null,
		rootFolderId: rootFolderId ?? target?.defaultRootFolderId ?? null
	};
}

export async function addOneMusicAlbum(
	ref: AddOneAlbumRef,
	options: AddOneAlbumOptions
): Promise<AddOneAlbumResult> {
	let result;
	if (ref.deezerAlbumId) {
		// The id is already known - there is nothing to resolve, so this skips
		// MusicBrainz entirely rather than searching by title to find an id it
		// already has. MusicBrainz is a metadata provider, not the only one: a
		// later metadata refresh can still attach a release group to this row.
		const catalog = await catalogAlbum(ref.deezerAlbumId);
		result = musicAlbumService.addCatalogAlbum({
			album: catalog.album,
			artist: catalog.artist,
			tracks: catalog.tracks,
			libraryId: options.libraryId,
			rootFolderId: options.rootFolderId,
			monitored: options.monitored,
			qualityProfileId: options.qualityProfileId
		});
		queueArtistLink(result.albumId);
	} else {
		if (!ref.releaseGroupMbid) {
			throw new AddAlbumValidationError('Provide exactly one of releaseGroupMbid or deezerAlbumId');
		}

		let releaseGroup: MusicReleaseGroup;
		let release: MusicRelease;
		if (ref.releaseMbid) {
			// A specific edition was picked (manual search) - the primary-release
			// shortcut below does not support choosing one, so this path still pays
			// the full three round trips: group, every edition (to validate the
			// pick belongs to it), then that edition itself.
			releaseGroup = await musicBrainz.getReleaseGroup(ref.releaseGroupMbid);
			const editions = await musicBrainz.getReleaseGroupReleases(releaseGroup.mbid);
			if (!editions.some((edition) => edition.mbid === ref.releaseMbid)) {
				throw new AddAlbumValidationError('That edition does not belong to the release group');
			}
			release = await musicBrainz.getRelease(ref.releaseMbid);
		} else {
			// The common path - the group, its primary official edition and that
			// edition's tracklist in one request, same cache the playlist importer
			// warms: a quick-add that already prefetched this pays nothing here.
			const cached = getCachedRelease(ref.releaseGroupMbid)?.value ?? null;
			if (cached) {
				({ group: releaseGroup, release } = cached);
			} else {
				const fetched = await musicBrainz.getReleaseGroupWithTracklist(ref.releaseGroupMbid);
				setCachedRelease(ref.releaseGroupMbid, fetched);
				({ group: releaseGroup, release } = fetched);
			}
		}

		// A release with no tracklist is nothing to monitor, match files against,
		// or search for - usually a bootleg/video-only entry MusicBrainz still
		// lists as a release. Reject it rather than add a dead album row.
		if (release.trackCount === 0) {
			throw new AddAlbumValidationError(
				`"${releaseGroup.title}" has no tracks in MusicBrainz and cannot be added`
			);
		}

		result = musicAlbumService.addAlbum({
			releaseGroup,
			release,
			libraryId: options.libraryId,
			rootFolderId: options.rootFolderId,
			monitored: options.monitored,
			qualityProfileId: options.qualityProfileId
		});
	}

	const album = musicAlbumService.getAlbum(result.albumId);

	// The add answers now; the search runs behind it, the same way a movie's
	// search-on-add does. Only a new album is searched.
	if (options.searchOnAdd && result.created && album) {
		void searchAddedAlbums([{ id: album.id, title: album.title, artistName: album.artistName }]);
	}

	return { albumId: result.albumId, created: result.created, album };
}
