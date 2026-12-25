/**
 * An album's data straight from the catalog, with no MusicBrainz involved.
 *
 * Deezer already carries everything an add needs - title, tracklist, disc and
 * track numbers, duration, release date, record type - for any album whose id
 * is already known. The two calls here are unmetered, unlike MusicBrainz's
 * rate-gated lookups, so this is both the fallback for albums MusicBrainz has
 * never catalogued and the fast path for anything Discover already resolved
 * to a Deezer id: there is nothing to search when the id is already in hand.
 */
import { deezer, type DeezerApi } from '#lib/server/catalog/deezerApi.js';

/** `status` is the HTTP answer a route should give: 404 for a gone album, 502 for a bad catalog response. */
export class CatalogAlbumError extends Error {
	constructor(
		message: string,
		readonly status: 404 | 502 = 502
	) {
		super(message);
		this.name = 'CatalogAlbumError';
	}
}

export interface CatalogAlbumResult {
	album: {
		sourceId: string;
		title: string;
		releaseDate: string | null;
		year: number | null;
		primaryType: string | null;
		barcode: string | null;
	};
	artist: { name: string };
	tracks: Array<{
		title: string;
		duration: number | null;
		discNumber: number | null;
		trackNumber: number | null;
	}>;
}

function catalogPrimaryType(recordType: string | undefined): string | null {
	if (!recordType) return null;
	if (recordType === 'compile') return 'Compilation';
	if (recordType === 'ep') return 'EP';
	return recordType.charAt(0).toUpperCase() + recordType.slice(1);
}

function yearOfDate(value: string | null | undefined): number | null {
	const match = /^(\d{4})/.exec(value ?? '');
	return match ? Number(match[1]) : null;
}

export async function catalogAlbum(
	sourceId: string,
	api: DeezerApi = deezer
): Promise<CatalogAlbumResult> {
	const album = await api.album(sourceId);
	if (!album) throw new CatalogAlbumError(`The catalog no longer has album ${sourceId}`, 404);
	if (!album.artist?.name) {
		throw new CatalogAlbumError(`The catalog album ${sourceId} has no artist`, 502);
	}
	const tracks = await api.albumTracks(sourceId);
	if (tracks.length === 0) {
		throw new CatalogAlbumError(`The catalog returned no tracks for album ${sourceId}`, 502);
	}
	return {
		album: {
			sourceId,
			title: album.title,
			releaseDate: album.release_date ?? null,
			year: yearOfDate(album.release_date),
			primaryType: catalogPrimaryType(album.record_type),
			barcode: album.upc ?? null
		},
		artist: { name: album.artist.name },
		tracks: tracks.map((track) => ({
			title: track.title,
			duration: track.duration ?? null,
			discNumber: track.disk_number ?? 1,
			trackNumber: track.track_position ?? null
		}))
	};
}
