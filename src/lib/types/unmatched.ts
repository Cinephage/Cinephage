/**
 * Types for unmatched files feature
 */
import type { MusicMatchId } from '#lib/components/library/import/types.js';

export interface UnmatchedFile {
	id: string;
	path: string;
	rootFolderId: string | null;
	rootFolderPath: string | null;
	mediaType: 'movie' | 'tv' | 'music';
	size: number | null;
	parsedTitle: string | null;
	parsedYear: number | null;
	parsedSeason: number | null;
	parsedEpisode: number | null;
	/** Music files only: parsed artist name for the folder. */
	parsedArtist: string | null;
	suggestedMatches: SuggestedMatch[] | null;
	reason: UnmatchedReason | null;
	discoveredAt: string;
	correlationId: string | null;
}

export type SuggestedMatch =
	| {
			tmdbId: number;
			title: string;
			year?: number;
			confidence: number;
	  }
	| {
			musicId: MusicMatchId;
			title: string;
			artistName: string;
			trackCount?: number;
			coverUrl?: string;
			confidence: number;
	  };

export type UnmatchedReason =
	| 'released'
	| 'no_match'
	| 'low_confidence'
	| 'multiple_matches'
	| 'ambiguous'
	| 'rejected'
	| 'parse_error'
	| 'parse_failed'
	| 'manual_review'
	| 'root_folder_conflict';

export interface UnmatchedFolder {
	folderPath: string;
	folderName: string;
	mediaType: 'movie' | 'tv' | 'music';
	fileCount: number;
	files: UnmatchedFile[];
	reasons: UnmatchedReason[];
	commonParsedTitle: string | null;
	isShowFolder: boolean;
	showName?: string;
	seasonFolders?: SeasonFolderInfo[];
}

interface SeasonFolderInfo {
	path: string;
	name: string;
	seasonNumber?: number;
	fileCount: number;
}

export interface UnmatchedFilters {
	mediaType?: 'movie' | 'tv' | 'music';
	groupBy?: 'immediate' | 'show';
	search?: string;
}

export interface PaginationState {
	page: number;
	limit: number;
	total: number;
	totalPages: number;
}

export interface MatchRequest {
	fileIds: string[];
	/** Movie/tv matches only. */
	tmdbId?: number;
	/** Music matches only. */
	musicId?: MusicMatchId;
	mediaType: 'movie' | 'tv' | 'music';
	season?: number;
	episode?: number;
	/** Last episode when the file holds several, starting at `episode` */
	episodeEnd?: number;
	episodeMapping?: Record<string, { season: number; episode: number; episodes?: number[] }>;
	/** Music matches only: false for bulk actions, which must not move files. */
	allowMove?: boolean;
	/** Music matches only: the track picked per file id. */
	trackMapping?: Record<string, { discNumber: number; trackNumber: number }>;
}

export interface MatchResult {
	fileId: string;
	filePath: string;
	matched: boolean;
	tmdbId?: number;
	musicId?: MusicMatchId;
	title?: string;
	confidence: number;
	reason?: string;
}

export interface BatchMatchResult {
	success: boolean;
	matched: number;
	failed: number;
	errors: string[];
	mediaId?: string;
}

export interface ProcessResult {
	success: boolean;
	processed: number;
	matched: number;
	failed: number;
	results: MatchResult[];
}

export interface LibraryIssue {
	id: string;
	title: string;
	year: number | null;
	mediaType: 'movie' | 'tv';
	posterPath: string | null;
	issue: 'missing_root_folder' | 'invalid_root_folder';
}

export interface RootFolderOption {
	id: string;
	name: string;
	path: string;
	mediaType: 'movie' | 'tv';
}

export type ViewMode = 'list' | 'folder';
