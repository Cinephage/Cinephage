/**
 * "Refresh metadata" for a library artist or album, from whichever provider
 * knows it: MusicBrainz when the row is linked, Deezer when it is not.
 */
import { eq } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { albums, artists, mediaItems } from '#lib/server/db/schema.js';
import { deezer } from '#lib/server/catalog/deezerApi.js';
import { createChildLogger } from '#lib/logging/index.js';
import { NotFoundError, ValidationError } from '#lib/errors/index.js';
import { forgetArtistImage } from './artist-image-cache.js';
import { autoLinkArtist } from './artist-link.js';
import { cacheAlbum, refreshArtistCatalog } from './catalog-cache.js';
import { catalogAlbum } from './deezerCatalogAlbum.js';
import { fetchDeezerArtistSupplement, findDeezerAlbumId } from './detail.js';
import { musicAlbumService } from './MusicAlbumService.js';
import { musicArtistService } from './MusicArtistService.js';
import { invalidatePageCache } from './pageCache.js';

const logger = createChildLogger({ module: 'MusicMetadataRefresh', logDomain: 'system' });

function warn(context: Record<string, unknown>, message: string) {
	return (error: unknown) => {
		logger.warn(
			{ ...context, err: error instanceof Error ? error.message : String(error) },
			message
		);
	};
}

/** Deezer has a picture and genres for an artist, and nothing else to re-read. */
async function refreshFromDeezer(artistId: string, name: string): Promise<void> {
	const { deezerId } = await fetchDeezerArtistSupplement(name);
	if (!deezerId)
		throw new ValidationError('Neither MusicBrainz nor Deezer could match this artist');

	const [releases, genreList] = await Promise.all([
		deezer.artistAlbums(deezerId, 100),
		deezer.genres()
	]);
	const used = new Set(releases.map((release) => release.genre_id));
	const genres = genreList.flatMap((genre) => (used.has(genre.id) ? [genre.name] : []));
	db.update(artists)
		.set({ ...(genres.length > 0 ? { genres } : {}), refreshedAt: new Date().toISOString() })
		.where(eq(artists.id, artistId))
		.run();
}

export async function refreshArtistMetadata(artistId: string) {
	const artist = musicArtistService.getArtist(artistId);
	if (!artist) throw new NotFoundError('Artist', artistId);
	// Start from the providers, not from what the pages remembered.
	invalidatePageCache();

	// An unlinked artist may be provable by now.
	if (!artist.mbid) {
		await autoLinkArtist(artistId).catch(warn({ artistId }, '[Refresh] artist link failed'));
	}
	const { mbid, name } = musicArtistService.getArtist(artistId)!;
	if (mbid) {
		await musicArtistService.refreshArtist(artistId);
		// The stored copy is a convenience; the library row is already updated.
		await refreshArtistCatalog(mbid).catch(warn({ artistId }, '[Refresh] catalog copy failed'));
	} else {
		await refreshFromDeezer(artistId, name);
	}
	await forgetArtistImage(artistId);
	invalidatePageCache();
	return musicArtistService.getArtist(artistId)!;
}

export async function refreshAlbumMetadata(albumId: string) {
	const row = db
		.select({
			mbid: albums.mbid,
			title: albums.title,
			primaryType: albums.primaryType,
			artist: artists.name,
			artistMbid: artists.mbid,
			providerRefs: mediaItems.providerRefs
		})
		.from(albums)
		.innerJoin(artists, eq(albums.artistId, artists.id))
		.leftJoin(mediaItems, eq(albums.mediaItemId, mediaItems.id))
		.where(eq(albums.id, albumId))
		.get();
	if (!row) throw new NotFoundError('Album', albumId);
	invalidatePageCache();

	if (row.mbid) {
		await musicAlbumService.refreshAlbum(albumId);
		if (row.artistMbid) {
			await cacheAlbum(row.mbid, row.artistMbid).catch(
				warn({ albumId }, '[Refresh] catalog copy failed')
			);
		}
	} else {
		const deezerId =
			row.providerRefs?.deezer ?? (await findDeezerAlbumId(row.artist, row.title, row.primaryType));
		if (!deezerId)
			throw new ValidationError('Neither MusicBrainz nor Deezer could match this album');
		musicAlbumService.applyCatalogRefresh(albumId, await catalogAlbum(String(deezerId)));
	}
	invalidatePageCache();
	return musicAlbumService.getAlbum(albumId)!;
}
