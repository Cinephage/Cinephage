import { apiPost } from './client.js';

export interface AddMusicAlbumRequest {
	releaseGroupMbid: string;
	releaseMbid?: string | null;
	libraryId?: string | null;
	rootFolderId?: string | null;
	monitored?: boolean;
	searchOnAdd?: boolean;
	qualityProfileId?: string | null;
}

export interface AddMusicAlbumResponse {
	success: boolean;
	created: boolean;
	albumId: string;
	album?: { id: string; title: string; searchWarning?: string } | null;
}

export async function addMusicAlbum(payload: AddMusicAlbumRequest) {
	return apiPost<AddMusicAlbumResponse>('/api/music/albums', payload);
}

export interface AddMusicArtistRequest {
	artist: { mbid: string; name: string };
	limit?: number;
	libraryId?: string | null;
	rootFolderId?: string | null;
	monitored?: boolean;
	searchOnAdd?: boolean;
	qualityProfileId?: string | null;
}

export interface AddMusicArtistResponse {
	success: boolean;
	added?: number;
	remaining?: number;
	artistId?: string;
}

export async function addMusicArtist(payload: AddMusicArtistRequest) {
	return apiPost<AddMusicArtistResponse>('/api/music/artists', payload);
}
