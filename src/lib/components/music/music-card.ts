/**
 * Card view models for the music surfaces.
 *
 * Kept in a plain module (not the components) so the library list, the artist
 * page and the discover pages all build the same shape from their own queries,
 * and a prop rename cannot silently drift between them.
 */

/** Everything a music card needs - a subset of AlbumSummary, plus display text. */
export interface AlbumCardData {
	/** False locks monitoring below the artist: nothing under it is searched. */
	artistMonitored?: boolean | null;
	/** Monitored, with only some of its tracks monitored. */
	partiallyMonitored?: boolean;
	id: string;
	title: string;
	artistName: string;
	/** Library artist id, when the album has a library row behind it. */
	artistId?: string | null;
	/** MusicBrainz artist id, for the discover artist page. */
	artistMbid?: string | null;
	year?: number | null;
	primaryType?: string | null;
	trackCount?: number | null;
	duration?: number | null;
	monitored?: boolean | null;
	hasFile?: boolean | null;
	/** Non-null when the album is served by shortcuts, not local files. */
	streamSource?: string | null;
	hasCover?: boolean;
	/** Release-group MBID - the key the discover album route takes. */
	mbid?: string | null;
	/** Tracks that actually have a file, the way a series counts episode files.
	 *  Undefined where the caller has no library tracklist to count (Discover). */
	fileTrackCount?: number | null;
	/** Bytes of the album's files, and when it was added; library lists only. */
	sizeBytes?: number | null;
	added?: string | null;
}

export interface ArtistCardData {
	/** Monitored, with only some of its tracks monitored. */
	partiallyMonitored?: boolean;
	id: string;
	name: string;
	/** Album that supplies the tile art (the artist has no portrait cache yet). */
	coverAlbumId?: string | null;
	albumCount: number;
	inLibraryCount: number;
	monitored?: boolean | null;
	/** MusicBrainz artist id; present on both library and discover tiles. */
	mbid?: string | null;
	type?: string | null;
	country?: string | null;
	/** Downloaded bytes, add date and profile in force; library lists only. */
	sizeBytes?: number | null;
	added?: string | null;
	effectiveProfileId?: string | null;
}

/** Everything the album hero renders: the album row plus its edition facts. */
export interface AlbumHeroAlbum {
	/** False locks the monitor action. */
	artistMonitored?: boolean | null;
	id: string;
	title: string;
	artistName: string;
	artistMbid?: string | null;
	year?: number | null;
	primaryType?: string | null;
	secondaryTypes?: string[] | null;
	status?: string | null;
	labelName?: string | null;
	catalogNumber?: string | null;
	barcode?: string | null;
	country?: string | null;
	mediaCount?: number | null;
	trackCount?: number | null;
	duration?: number | null;
	hasFile?: boolean | null;
	/** Non-null when the album is served by a streaming source, not files. */
	streamSource?: string | null;
	monitored?: boolean | null;
	path?: string | null;
	releaseMbid?: string | null;
	mbid?: string | null;
	/** MusicBrainz release-group genres, cached with the metadata. */
	genres?: string[] | null;
	/** Set when the album also has a Deezer edition, for a second source link. */
	deezerAlbumId?: string | null;
	/** MusicBrainz first-release date (YYYY-MM-DD, or a partial prefix of it). */
	firstReleaseDate?: string | null;
	/** Deezer's fan count; null when the album has no Deezer match to ask. */
	fans?: number | null;
	/** The album artist's Deezer "related artists"; empty when the album has
	 *  no Deezer match to ask. */
	similarArtists?: AlbumHeroSimilarArtist[];
	/** The album's own tracklist, for the hero's track-progress badge. Absent on Discover. */
	tracks?: { hasFile: boolean | null }[];
	/** Sum of its files' bytes; absent on Discover, which has no files of its own. */
	sizeBytes?: number | null;
}

/** One circular-avatar row entry in {@link AlbumHeroAlbum.similarArtists}. */
export interface AlbumHeroSimilarArtist {
	deezerId: number;
	name: string;
	imageUrl: string | null;
}

/** The track's own file, the way an episode row reads its file record. */
export interface TrackFile {
	id: string;
	relativePath: string;
	sizeBytes: number | null;
	format: string | null;
	bitrateKbps: number | null;
	bitDepth: number | null;
	sampleRateHz: number | null;
}

/** One track row, as every tracklist surface renders it. */
export interface TrackListTrack {
	id: string;
	title: string;
	artistCredit: string | null;
	discNumber: number | null;
	trackNumber: number | null;
	duration: number | null;
	hasFile: boolean | null;
	/** Copied from the album: a streamed album's tracks have no file of their own. */
	streamSource?: string | null;
	/** Stream-backed, and the provider could not match it inside the retry window. */
	streamUnavailable?: boolean;
	/** False when the album came along for other songs (a playlist import). */
	monitored?: boolean | null;
	/** Deezer's 30s preview clip; null/undefined on a MusicBrainz-sourced track. */
	previewUrl?: string | null;
	/** Set on a catalog page whose track the library can play in full. */
	libraryTrackId?: string | null;
	/** Deezer's own explicit-lyrics flag; null/undefined on a MusicBrainz-sourced track. */
	explicit?: boolean | null;
	/** Null when the track has no file of its own (missing, or stream-backed). */
	file?: TrackFile | null;
	/** Set on lists that span albums, which name these on each row. */
	artistId?: string;
	artistName?: string;
	albumId?: string;
	albumTitle?: string;
	albumMonitored?: boolean | null;
	artistMonitored?: boolean | null;
}

/**
 * What backs a track: its own file, the album's `.strm` shortcut, or nothing.
 *
 * A stream-backed album writes one shortcut per track and no local audio, so
 * `hasFile: false` alone is not "missing" - reading it that way painted every
 * track of a streaming album red while Jellyfin was playing it fine.
 */
export type TrackAvailability = 'downloaded' | 'streaming' | 'unavailable' | 'missing';

export function trackAvailability(track: {
	hasFile?: boolean | null;
	streamSource?: string | null;
	streamUnavailable?: boolean | null;
}): TrackAvailability {
	if (track.hasFile) return 'downloaded';
	if (!track.streamSource) return 'missing';
	// A shortcut exists, but nothing behind it plays: that is a different
	// answer from "streaming" and pretending otherwise hides a broken track.
	return track.streamUnavailable ? 'unavailable' : 'streaming';
}

/** An album's track-file completion, the way a season reports its episode files. */
export interface TrackProgress {
	fileTrackCount: number;
	trackCount: number;
	percent: number;
}

/**
 * An album is a group of tracks the way a season is a group of episodes, so
 * its row/hero needs the same "n/n" + percent reading a season gets instead
 * of one binary file/missing badge. A stream-backed album has no per-track
 * files of its own but is playable as a whole unit, so every track counts as
 * present - the same rule the file-status filters and `fileTrackCount` on
 * `listAlbumsPage` already use.
 */
export function trackProgress(album: {
	trackCount?: number | null;
	streamSource?: string | null;
	tracks?: { hasFile: boolean | null }[];
}): TrackProgress | null {
	const trackCount = album.trackCount ?? album.tracks?.length ?? 0;
	if (trackCount <= 0) return null;
	const fileTrackCount = album.streamSource
		? trackCount
		: (album.tracks?.filter((track) => track.hasFile).length ?? 0);
	return {
		fileTrackCount,
		trackCount,
		percent: Math.round((fileTrackCount / trackCount) * 100)
	};
}

/** "2h 14m" / "47m" - the same shape the movie runtime line uses. */
export function formatRuntime(seconds: number | null | undefined): string | null {
	if (!seconds || seconds <= 0) return null;
	const hours = Math.floor(seconds / 3600);
	const minutes = Math.round((seconds % 3600) / 60);
	if (hours > 0) return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
	return `${minutes}m`;
}

/** Album plus its tracklist - the shape the artist page's accordion needs. */
export type AlbumWithTracks = AlbumCardData & { tracks: TrackListTrack[] };

/** One row of the songs table, across the whole library. */
export interface TrackTableRow {
	albumMonitored?: boolean | null;
	artistMonitored?: boolean | null;
	explicit?: boolean | null;
	/** False when the album came along for other songs (a playlist import). */
	monitored?: boolean | null;
	id: string;
	albumId: string;
	albumTitle: string;
	artistId: string;
	artistName: string;
	title: string;
	artistCredit: string | null;
	discNumber: number | null;
	trackNumber: number | null;
	duration: number | null;
	hasFile: boolean | null;
	/** Copied from the album, for the same reason as TrackListTrack. */
	streamSource?: string | null;
	/** Null when the track has no file of its own (missing, or stream-backed). */
	file?: TrackFile | null;
}

/**
 * Collaborators across a discography, most-credited first.
 *
 * Track credits are free text ("Chris Webby, Knowledge"), so this is a
 * deliberate heuristic: split on the separators MusicBrainz actually emits,
 * drop the artist themselves, and rank by how often a name appears. It feeds a
 * cast-style row of bubbles, not a data model.
 */
export function deriveFeaturedArtists(
	credits: Array<string | null>,
	artistName: string,
	limit = 8
): string[] {
	const self = artistName.trim().toLowerCase();
	const counts = new Map<string, number>();
	for (const credit of credits) {
		if (!credit) continue;
		for (const part of credit.split(/\s*(?:,|&|\bfeat\.|\bft\.|\sx\s)\s*/i)) {
			const name = part.trim();
			if (!name || name.toLowerCase() === self) continue;
			counts.set(name, (counts.get(name) ?? 0) + 1);
		}
	}
	return [...counts.entries()]
		.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
		.slice(0, limit)
		.map(([name]) => name);
}

/** The editable release facts, shared by the album page and its edit modal. */
export interface AlbumEditData {
	title: string;
	year: number | null;
	primaryType: string | null;
	labelName: string | null;
	catalogNumber: string | null;
	barcode: string | null;
	country: string | null;
	/** null clears the album's own choice and inherits the artist/library. */
	qualityProfileId: string | null;
	rootFolderId?: string;
	moveFilesOnRootChange?: boolean;
	folderPath?: string;
}

/** An album that is monitored while only some of its tracks are, as a TV season can be. */
export function isAlbumPartiallyMonitored(album: {
	monitored?: boolean | null;
	tracks: { monitored?: boolean | null }[];
}): boolean {
	if (!album.monitored) return false;
	const wanted = album.tracks.filter((track) => track.monitored !== false).length;
	return wanted > 0 && wanted < album.tracks.length;
}
