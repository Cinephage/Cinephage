/**
 * "Has this album been requested?" for pages that may only know it by name.
 * Matches the way the library check does, so both agree on what is one album.
 */
import { and, eq, inArray } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { albums, artists, requests } from '#lib/server/db/schema.js';
import type { StoredAlbum } from '#lib/server/music/album-identity.js';
import type { RequestStatus } from './types.js';

export type RequestedAlbum = StoredAlbum & { status: string; decidedAt: string | null };

/** A failed request is not on its way, so by default it does not count. */
const ON_ITS_WAY: readonly RequestStatus[] = ['pending', 'approved', 'awaiting_target'];

/** Music requests from anyone, shaped for `matchStoredAlbum`; `id` is the request's. */
export function requestedAlbums(statuses = ON_ITS_WAY): RequestedAlbum[] {
	return db
		.select({
			id: requests.id,
			mbid: requests.mbid,
			deezerId: requests.deezerAlbumId,
			title: requests.title,
			status: requests.status,
			decidedAt: requests.decidedAt,
			artistName: requests.artistName,
			// Requests made before the artist was recorded: ask the library row.
			libraryArtist: artists.name,
			primaryType: requests.primaryType
		})
		.from(requests)
		.leftJoin(albums, eq(requests.albumId, albums.id))
		.leftJoin(artists, eq(albums.artistId, artists.id))
		.where(and(eq(requests.mediaType, 'music'), inArray(requests.status, [...statuses])))
		.all()
		.map(({ artistName, libraryArtist, ...row }) => ({
			...row,
			artist: artistName ?? libraryArtist ?? '',
			barcode: null,
			hasFile: null
		}));
}
