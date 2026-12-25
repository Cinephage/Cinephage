/** Shapes shared by the "Add music" modal and its search endpoints. */

export type MusicAddProvider = 'deezer' | 'musicbrainz';
export type MusicAddKind = 'artist' | 'album' | 'song';
/** Which release types adding a whole artist takes. */
export type MusicAddReleases = 'albums' | 'albumsEps' | 'all';

export interface MusicAddRow {
	key: string;
	kind: MusicAddKind;
	title: string;
	subtitle: string | null;
	year: number | null;
	imageUrl: string | null;
	/** Artist rows on MusicBrainz. */
	artistMbid: string | null;
	sortName: string | null;
	/** Artist rows on Deezer. */
	deezerArtistId: number | null;
	/** What adding an album or song row stores; a song is added as its album. */
	releaseGroupMbid: string | null;
	deezerAlbumId: string | null;
	/** Song rows: the album they would add. */
	albumTitle: string | null;
	/** The library artist (artist rows) or album this row already is; null when it is not stored. */
	libraryItemId: string | null;
}
