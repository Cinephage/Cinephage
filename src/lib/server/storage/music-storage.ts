/**
 * Music's side of Storage Status. Albums are not part of the reconciled
 * storage_items table (that is keyed by TMDB id and video files), so the
 * insight rules, their item lists and the Media Explorer read albums, track
 * files and synced server tracks through here instead.
 */
import { eq } from 'drizzle-orm';
import type { db } from '#lib/server/db/index.js';
import {
	albums,
	artists,
	mediaBrowserServers,
	mediaServerSyncedItems,
	rootFolders,
	trackFiles,
	tracks
} from '#lib/server/db/schema.js';

type Db = typeof db;

export interface LocalTrackFile {
	id: string;
	trackId: string | null;
	relativePath: string;
	sizeBytes: number | null;
	format: string | null;
	bitrateKbps: number | null;
	bitDepth: number | null;
	sampleRateHz: number | null;
}

export interface LocalAlbum {
	id: string;
	title: string;
	artistName: string;
	year: number | null;
	path: string | null;
	libraryId: string | null;
	rootFolderId: string | null;
	monitored: boolean;
	added: string | null;
	files: LocalTrackFile[];
	/** Tracks on the album's tracklist. */
	trackTotal: number;
}

export interface ServerAlbum {
	key: string;
	artistName: string;
	title: string;
	trackTotal: number;
	playCount: number;
	isPlayed: boolean;
	lastPlayedDate: string | null;
}

/**
 * Servers and Cinephage share no id for an album, so they are matched on
 * artist and title with case, accents and punctuation ignored.
 */
export function albumKey(artistName: string, title: string): string {
	const normalize = (value: string) =>
		value
			.normalize('NFKD')
			.replace(/\p{M}/gu, '')
			.toLowerCase()
			.replace(/[^\p{L}\p{N}]+/gu, '');
	return `${normalize(artistName)}|${normalize(title)}`;
}

export function loadLocalAlbums(database: Db): LocalAlbum[] {
	const rows = database
		.select({
			id: albums.id,
			title: albums.title,
			artistName: artists.name,
			year: albums.year,
			path: albums.path,
			libraryId: albums.libraryId,
			rootFolderId: albums.rootFolderId,
			monitored: albums.monitored,
			added: albums.added
		})
		.from(albums)
		.innerJoin(artists, eq(albums.artistId, artists.id))
		.all();
	if (rows.length === 0) return [];

	const filesByAlbum = new Map<string, LocalTrackFile[]>();
	for (const file of database
		.select({
			id: trackFiles.id,
			albumId: trackFiles.albumId,
			trackId: trackFiles.trackId,
			relativePath: trackFiles.relativePath,
			sizeBytes: trackFiles.sizeBytes,
			format: trackFiles.format,
			bitrateKbps: trackFiles.bitrateKbps,
			bitDepth: trackFiles.bitDepth,
			sampleRateHz: trackFiles.sampleRateHz
		})
		.from(trackFiles)
		.all()) {
		const list = filesByAlbum.get(file.albumId);
		if (list) list.push(file);
		else filesByAlbum.set(file.albumId, [file]);
	}

	const trackTotals = new Map<string, number>();
	for (const track of database.select({ albumId: tracks.albumId }).from(tracks).all()) {
		trackTotals.set(track.albumId, (trackTotals.get(track.albumId) ?? 0) + 1);
	}

	return rows.map((row) => ({
		...row,
		monitored: row.monitored ?? true,
		files: filesByAlbum.get(row.id) ?? [],
		trackTotal: trackTotals.get(row.id) ?? 0
	}));
}

/** Albums reported by enabled media servers, keyed by {@link albumKey}. */
export function loadServerAlbums(database: Db): Map<string, ServerAlbum> {
	const enabled = new Set(
		database
			.select({ id: mediaBrowserServers.id })
			.from(mediaBrowserServers)
			.where(eq(mediaBrowserServers.enabled, true))
			.all()
			.map((server) => server.id)
	);
	const result = new Map<string, ServerAlbum>();
	if (enabled.size === 0) return result;

	for (const item of database
		.select()
		.from(mediaServerSyncedItems)
		.where(eq(mediaServerSyncedItems.itemType, 'track'))
		.all()) {
		if (!enabled.has(item.serverId) || !item.artistName || !item.albumName) continue;
		const key = albumKey(item.artistName, item.albumName);
		let album = result.get(key);
		if (!album) {
			album = {
				key,
				artistName: item.artistName,
				title: item.albumName,
				trackTotal: 0,
				playCount: 0,
				isPlayed: false,
				lastPlayedDate: null
			};
			result.set(key, album);
		}
		album.trackTotal++;
		album.playCount += item.playCount ?? 0;
		album.isPlayed ||= Boolean(item.isPlayed);
		if (item.lastPlayedDate && item.lastPlayedDate > (album.lastPlayedDate ?? '')) {
			album.lastPlayedDate = item.lastPlayedDate;
		}
	}
	return result;
}

/**
 * Albums present on one side only. As for movies and TV, anything an enabled
 * server does not report is missing from it, including when it reports no music.
 */
export function findMusicSyncGaps(database: Db): {
	missingFromServer: LocalAlbum[];
	untracked: ServerAlbum[];
} {
	const hasServer = database
		.select({ id: mediaBrowserServers.id })
		.from(mediaBrowserServers)
		.where(eq(mediaBrowserServers.enabled, true))
		.get();
	if (!hasServer) return { missingFromServer: [], untracked: [] };

	const server = loadServerAlbums(database);
	const local = loadLocalAlbums(database).filter((album) => album.files.length > 0);
	const localKeys = new Set(local.map((album) => albumKey(album.artistName, album.title)));
	return {
		missingFromServer: local.filter(
			(album) => !server.has(albumKey(album.artistName, album.title))
		),
		untracked: [...server.values()].filter((album) => !localKeys.has(album.key))
	};
}

export function findUnplayedAlbums(database: Db, addedBefore: string): LocalAlbum[] {
	const server = loadServerAlbums(database);
	if (server.size === 0) return [];
	return loadLocalAlbums(database).filter((album) => {
		if (album.files.length === 0 || !album.added || album.added >= addedBefore) return false;
		const match = server.get(albumKey(album.artistName, album.title));
		return match !== undefined && match.playCount === 0 && !match.isPlayed;
	});
}

/** Albums holding more than one file for the same track. */
export function findDuplicateTrackAlbums(
	database: Db
): Array<{ albumId: string; title: string; artistName: string; extraFiles: number }> {
	return loadLocalAlbums(database).flatMap((album) => {
		const linked = album.files.filter((file) => file.trackId !== null);
		const extraFiles = linked.length - new Set(linked.map((file) => file.trackId)).size;
		return extraFiles > 0
			? [{ albumId: album.id, title: album.title, artistName: album.artistName, extraFiles }]
			: [];
	});
}

export function rootFolderPaths(database: Db): Map<string, string> {
	return new Map(
		database
			.select({ id: rootFolders.id, path: rootFolders.path })
			.from(rootFolders)
			.all()
			.map((folder) => [folder.id, folder.path])
	);
}

/** "24-bit / 96 kHz" for lossless files, "320 kbps" for lossy ones. */
export function audioQualityLabel(
	file: Pick<LocalTrackFile, 'bitDepth' | 'sampleRateHz' | 'bitrateKbps'>
): string | null {
	if (file.bitDepth && file.sampleRateHz) {
		return `${file.bitDepth}-bit / ${file.sampleRateHz / 1000} kHz`;
	}
	return file.bitrateKbps ? `${file.bitrateKbps} kbps` : null;
}

export function albumCountLabel(count: number): string {
	return `${count} Album${count === 1 ? '' : 's'}`;
}
