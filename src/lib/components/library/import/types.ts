export type MediaType = 'movie' | 'tv' | 'music';

/** An existing artist or album row a music match resolved to. */
export type MusicLibraryId = { kind: 'artist'; id: string } | { kind: 'album'; id: string };

/**
 * Identifies a music match: an existing library row, or a catalog identity
 * not yet added to the library (a new artist from a MusicBrainz search
 * fallback, or a new album from the Deezer catalog fallback - exactly one
 * of `releaseGroupMbid`/`deezerAlbumId` is ever set, mirroring
 * `AddOneAlbumRef` in `addAlbum.ts`, which both ids are forwarded to as-is).
 */
export type MusicMatchId =
	| MusicLibraryId
	| { kind: 'newArtist'; mbid: string; name: string; sortName?: string | null }
	| {
			kind: 'newAlbum';
			releaseGroupMbid?: string;
			deezerAlbumId?: string;
			artistName: string;
	  };

export interface MatchResult {
	/** Movie/tv matches only; music matches have no TMDB id. */
	tmdbId?: number;
	/** Music matches only. */
	musicId?: MusicMatchId;
	title: string;
	year?: number;
	mediaType: MediaType;
	isAnime?: boolean;
	confidence: number;
	inLibrary: boolean;
	/** True when the library holds at least one file for this match. */
	hasFile?: boolean;
	libraryId?: string;
	rootFolderId?: string | null;
	rootFolderPath?: string | null;
	/** Music matches only: resolved artist name, when the match is an album. */
	artistName?: string;
	/** Music matches only: track count for an album match. */
	trackCount?: number;
	/** Music matches only: cover art for the candidate, library or catalog. */
	coverUrl?: string;
}

export interface DetectionGroup {
	id: string;
	displayName: string;
	sourceType: 'file' | 'folder';
	sourcePath: string;
	selectedFilePath: string;
	fileName: string;
	detectedFileCount: number;
	detectedSeasons?: number[];
	suggestedSeason?: number;
	parsedTitle: string;
	parsedYear?: number;
	parsedSeason?: number;
	parsedEpisode?: number;
	parsedEpisodes?: number[];
	/** Music groups only: parsed artist/album name for the folder. */
	parsedArtist?: string;
	parsedAlbum?: string;
	/** Music groups only: this track's own tag metadata (number/title), not
	 *  the album match - shown so a user can see exactly what's being
	 *  matched, the same way a TV row shows its detected S/E and title. */
	parsedTrackNumber?: number;
	parsedTrackTitle?: string;
	inferredMediaType: MediaType;
	matches?: MatchResult[];
}

export interface DetectionSection {
	id: string;
	label: string;
	mediaType: MediaType;
	items: DetectionGroup[];
	seasonSections?: TvSeasonSection[];
}

export interface TvSeasonSection {
	key: string;
	label: string;
	seasonNumber: number | null;
	items: DetectionGroup[];
}
