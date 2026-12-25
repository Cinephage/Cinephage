/**
 * Search for the "Add music" modal: one row shape for both providers, with each
 * row marked when the library already has it.
 */
import { releaseGroupCoverUrl } from '#lib/music/cover-art.js';
import type { DeezerAlbum, DeezerArtist, DeezerTrack } from '#lib/server/catalog/deezerApi.js';
import { deezer } from '#lib/server/catalog/deezerApi.js';
import type { MusicAddKind, MusicAddReleases, MusicAddRow } from '#lib/types/music-add.js';
import { findStoredArtist, identityKey, matchStoredAlbum, storedAlbums } from './album-identity.js';
import { musicBrainz } from './musicbrainz.js';

const SEARCH_LIMIT = 20;
/** Deezer returns one artist's releases in a single page up to this many. */
const DISCOGRAPHY_LIMIT = 500;

const RECORD_TYPES: Record<MusicAddReleases, string[]> = {
	albums: ['album'],
	albumsEps: ['album', 'ep'],
	all: ['album', 'ep', 'single']
};

export interface AddSearchInput {
	kind: MusicAddKind;
	query: string;
	/** MusicBrainz album and song searches can be narrowed by artist. */
	artist?: string;
}

function row(fields: Partial<MusicAddRow> & Pick<MusicAddRow, 'key' | 'kind' | 'title'>) {
	return {
		subtitle: null,
		year: null,
		imageUrl: null,
		artistMbid: null,
		sortName: null,
		deezerArtistId: null,
		releaseGroupMbid: null,
		deezerAlbumId: null,
		albumTitle: null,
		libraryItemId: null,
		...fields
	} satisfies MusicAddRow;
}

const yearOf = (date: string | null | undefined): number | null =>
	Number(date?.slice(0, 4)) || null;

export async function searchDeezerToAdd({ kind, query }: AddSearchInput): Promise<MusicAddRow[]> {
	if (kind === 'artist') {
		const hits = await deezer.search<DeezerArtist>('artist', query, SEARCH_LIMIT);
		return (
			hits
				// Deezer is full of empty profiles squatting on a real artist's name.
				.filter((artist) => (artist.nb_album ?? 0) > 0)
				.map((artist) =>
					row({
						key: `deezer-artist-${artist.id}`,
						kind,
						title: artist.name,
						imageUrl: artist.picture_medium ?? null,
						deezerArtistId: artist.id,
						libraryItemId: findStoredArtist(artist.name)?.id ?? null
					})
				)
		);
	}

	const stored = storedAlbums();
	if (kind === 'album') {
		const hits = await deezer.search<DeezerAlbum>('album', query, SEARCH_LIMIT);
		return hits.map((album) =>
			row({
				key: `deezer-album-${album.id}`,
				kind,
				title: album.title,
				subtitle: album.artist?.name ?? null,
				year: yearOf(album.release_date),
				imageUrl: album.cover_medium ?? null,
				deezerAlbumId: String(album.id),
				libraryItemId:
					matchStoredAlbum(stored, {
						deezerId: album.id,
						barcode: album.upc ?? null,
						title: album.title,
						artist: album.artist?.name ?? null
					})?.id ?? null
			})
		);
	}

	const hits = await deezer.search<DeezerTrack>('track', query, SEARCH_LIMIT);
	return hits.map((track) =>
		row({
			key: `deezer-track-${track.id}`,
			kind,
			title: track.title,
			subtitle: track.artist?.name ?? null,
			imageUrl: track.album?.cover_medium ?? null,
			deezerAlbumId: track.album?.id ? String(track.album.id) : null,
			albumTitle: track.album?.title ?? null,
			libraryItemId:
				matchStoredAlbum(stored, {
					deezerId: track.album?.id ?? null,
					title: track.album?.title ?? null,
					artist: track.artist?.name ?? null
				})?.id ?? null
		})
	);
}

export async function searchMusicBrainzToAdd({
	kind,
	query,
	artist = ''
}: AddSearchInput): Promise<MusicAddRow[]> {
	if (kind === 'artist') {
		const hits = await musicBrainz.searchArtists(query, SEARCH_LIMIT);
		return hits.map((hit) =>
			row({
				key: hit.mbid,
				kind,
				title: hit.name,
				subtitle: [hit.disambiguation, hit.type, hit.country].filter(Boolean).join(' · ') || null,
				artistMbid: hit.mbid,
				sortName: hit.sortName ?? null,
				libraryItemId: findStoredArtist(hit.name, hit.mbid)?.id ?? null
			})
		);
	}

	if (kind === 'album') {
		const hits = await musicBrainz.searchReleaseGroups({
			artist,
			album: query,
			limit: SEARCH_LIMIT
		});
		const stored = storedAlbums();
		return hits.map((group) =>
			row({
				key: group.mbid,
				kind,
				title: group.title,
				subtitle:
					[group.artist.name, group.primaryType, ...group.secondaryTypes]
						.filter(Boolean)
						.join(' · ') || null,
				year: group.year ?? null,
				imageUrl: releaseGroupCoverUrl(group.mbid, 250),
				releaseGroupMbid: group.mbid,
				libraryItemId:
					matchStoredAlbum(stored, {
						mbid: group.mbid,
						title: group.title,
						artist: group.artist.name,
						primaryType: group.primaryType
					})?.id ?? null
			})
		);
	}

	const hits = await musicBrainz.searchRecordings({ artist, track: query, limit: 25 });
	const stored = storedAlbums();
	return hits.map((hit) => {
		const group = hit.releaseGroup;
		return row({
			key: hit.mbid,
			kind,
			title: hit.title,
			subtitle: hit.artistCredit,
			imageUrl: group ? releaseGroupCoverUrl(group.mbid, 250) : null,
			releaseGroupMbid: group?.mbid ?? null,
			albumTitle: group?.title ?? null,
			libraryItemId: group ? (matchStoredAlbum(stored, { mbid: group.mbid })?.id ?? null) : null
		});
	});
}

/** The Deezer album ids that adding this artist would store. */
export async function deezerDiscography(
	artistId: number,
	releases: MusicAddReleases
): Promise<string[]> {
	const wanted = new Set(RECORD_TYPES[releases]);
	const seen = new Set<string>();
	const ids: string[] = [];
	for (const album of await deezer.artistAlbums(artistId, DISCOGRAPHY_LIMIT)) {
		const type = album.record_type ?? 'album';
		if (!wanted.has(type)) continue;
		// The same release is often listed twice (clean and explicit).
		const key = `${type}|${identityKey(album.title)}`;
		if (seen.has(key)) continue;
		seen.add(key);
		ids.push(String(album.id));
	}
	return ids;
}
