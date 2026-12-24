/** The music row shape the Discover surfaces hand to MusicRowCard. */
export type MusicRowItem = {
	id: string;
	title?: string;
	subtitle?: string | null;
	image_url?: string | null;
	media_type: 'music';
	/** MusicBrainz id, when the row came from MusicBrainz. */
	mbid?: string | null;
	/** Albums link to the album page, artists to the artist page, songs to their album. */
	musicKind?: 'album' | 'artist' | 'song';
	/** For a song row, the album whose page it opens. */
	album_title?: string | null;
	/** Deezer's own ids: a browse row has no MBID and links by these. */
	deezerId?: number | null;
	/** For a song row, the Deezer album id its page opens. */
	deezerAlbumId?: number | null;
	/** Album release year, when the provider carries a release date. */
	year?: number | null;
	/** Artist only: how many albums they have out. */
	albumCount?: number | null;
	/** Deezer's fan/listener count - the closest thing music has to a rating. */
	popularity?: number | null;
	/** Deezer's UPC, for reconciling against a library album with no Deezer id of its own. */
	barcode?: string | null;
	/** Set server-side: the album this row adds (itself, or its album for a song) is already in the library. */
	inLibrary?: boolean;
	/** Set server-side: an open request covers this album. */
	requested?: boolean;
};
