/**
 * The API-side half of showing a streamed album properly.
 *
 * A `.strm` shortcut carries no tags, so Jellyfin names each track after the
 * file (`01 First Song`) with no track number and no album - `song.nfo` is
 * ignored, and the filename is never parsed. The facts exist in Cinephage, so
 * the only remaining carrier is the media server's own item API: one POST per
 * track with the title, the disc/track numbers, the album and the album artist,
 * verified on Jellyfin 12.4 to persist across a metadata refresh once the name
 * is locked.
 *
 * This runs as a reconciliation, never as a one-shot: an item that Jellyfin has
 * not scanned yet is reported missing and picked up by the next pass, and a
 * track whose values already match costs nothing. That is what makes it safe to
 * call after a grab (retried a few times as the scan lands) and from the
 * nightly stream pass (which repairs anything a rescan or a restart lost).
 *
 * Plex is skipped: it has no per-item metadata API, and its scanner reads tags.
 */

import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { existsSync } from 'node:fs';
import { db } from '#lib/server/db/index.js';
import { albums, artists, tracks } from '#lib/server/db/schema.js';
import { createChildLogger } from '#lib/logging/index.js';
import {
	MediaBrowserClient,
	getMediaBrowserManager
} from '#lib/server/notifications/mediabrowser/index.js';
import type { MediaBrowserPathMapping } from '#lib/server/notifications/mediabrowser/types.js';
import { ALBUM_ART_FILE, shortcutDiscFolder, shortcutFileName } from './album-assets.js';
import { storedShortcutPaths } from './shortcut-paths.js';

const logger = createChildLogger({ module: 'MusicMediaServerItems', logDomain: 'system' });

const PAGE_SIZE = 1000;
const ITEM_FIELDS = 'Path,IndexNumber,ParentIndexNumber,Album,AlbumArtists,ImageTags';

/** The three calls this module makes on a server, so a test can stand in for one. */
export interface MusicLibraryClient {
	listLibraryItems(
		query: string,
		limit?: number
	): Promise<{ items: Record<string, unknown>[]; total: number }>;
	updateLibraryItem(itemId: string, body: Record<string, unknown>): Promise<boolean>;
	refreshItemImage(itemId: string): Promise<boolean>;
}

export interface MediaServerConnection {
	server: {
		id: string;
		name: string;
		serverType: string;
		pathMappings: MediaBrowserPathMapping[] | null;
	};
	client: MusicLibraryClient;
}

/** One media server's view of the music it has indexed, keyed by file path. */
interface ServerSnapshot {
	serverId: string;
	serverName: string;
	client: MusicLibraryClient;
	pathMappings: MediaBrowserPathMapping[] | null;
	audioByPath: Map<string, AudioItem>;
	albumByPath: Map<string, AlbumItem>;
}

interface AudioItem {
	id: string;
	name: string | null;
	indexNumber: number | null;
	parentIndexNumber: number | null;
	album: string | null;
	albumArtists: string[];
}

interface AlbumItem {
	id: string;
	hasPrimaryImage: boolean;
}

export interface AlbumStampPerServer {
	serverId: string;
	serverName: string;
	/** Tracks whose item did not exist yet - the next pass picks them up. */
	missing: number;
	/** Tracks that matched what the library says and were left alone. */
	unchanged: number;
	/** Tracks rewritten (a POST each). */
	updated: number;
	/** Album art uploads/refreshes triggered. */
	artRefreshed: number;
}

export interface AlbumStampSummary {
	albumId: string;
	tracks: number;
	missing: number;
	unchanged: number;
	updated: number;
	servers: AlbumStampPerServer[];
	/** Set when there was nothing to do; the run is not an error. */
	skipped: 'no-folder' | 'no-servers' | 'no-tracks' | null;
}

function normalizePath(value: string): string {
	return value.replace(/\\/g, '/').replace(/\/+$/, '');
}

/**
 * One sweep per run, shared across every album: the item list is the expensive
 * part of this module, and a library pass covers dozens of albums.
 */
export class MediaServerMusicIndex {
	private constructor(private readonly servers: ServerSnapshot[]) {}

	get serverCount(): number {
		return this.servers.length;
	}

	static async load(
		deps: { connections?: MediaServerConnection[] } = {}
	): Promise<MediaServerMusicIndex> {
		const connections = deps.connections ?? (await getMediaBrowserManager().getEnabledClients());
		const servers: ServerSnapshot[] = [];

		for (const { server, client } of connections) {
			if (server.serverType === 'plex') continue;

			const audioByPath = new Map<string, AudioItem>();
			const albumByPath = new Map<string, AlbumItem>();
			let start = 0;

			try {
				for (;;) {
					const page = await client.listLibraryItems(
						`/Items?Recursive=true&IncludeItemTypes=Audio,MusicAlbum&Fields=${ITEM_FIELDS}` +
							`&Limit=${PAGE_SIZE}&StartIndex=${start}`,
						PAGE_SIZE
					);
					for (const raw of page.items) {
						const path = normalizePath(String(raw.Path ?? ''));
						if (!path) continue;
						const type = String(raw.Type ?? '');
						if (type === 'Audio') {
							audioByPath.set(path, {
								id: String(raw.Id),
								name: raw.Name == null ? null : String(raw.Name),
								indexNumber: raw.IndexNumber == null ? null : Number(raw.IndexNumber),
								parentIndexNumber:
									raw.ParentIndexNumber == null ? null : Number(raw.ParentIndexNumber),
								album: raw.Album == null ? null : String(raw.Album),
								albumArtists: Array.isArray(raw.AlbumArtists)
									? raw.AlbumArtists.map((entry) =>
											String((entry as { Name?: unknown }).Name ?? '')
										)
									: []
							});
						} else if (type === 'MusicAlbum') {
							albumByPath.set(path, {
								id: String(raw.Id),
								hasPrimaryImage: Boolean(
									(raw.ImageTags as Record<string, string> | undefined)?.Primary
								)
							});
						}
					}
					start += page.items.length;
					if (page.items.length === 0 || start >= page.total) break;
				}
			} catch (error) {
				logger.warn(
					{
						serverId: server.id,
						serverName: server.name,
						err: error instanceof Error ? error.message : String(error)
					},
					'[MusicMediaServerItems] Could not read the server library'
				);
				continue;
			}

			servers.push({
				serverId: server.id,
				serverName: server.name,
				client,
				pathMappings: server.pathMappings ?? null,
				audioByPath,
				albumByPath
			});
		}

		return new MediaServerMusicIndex(servers);
	}

	async stampAlbum(albumId: string): Promise<AlbumStampSummary> {
		const summary: AlbumStampSummary = {
			albumId,
			tracks: 0,
			missing: 0,
			unchanged: 0,
			updated: 0,
			servers: [],
			skipped: null
		};

		const album = db
			.select({
				id: albums.id,
				title: albums.title,
				sortTitle: albums.sortTitle,
				path: albums.path,
				artist: artists.name
			})
			.from(albums)
			.innerJoin(artists, eq(albums.artistId, artists.id))
			.where(eq(albums.id, albumId))
			.get();

		if (!album?.path) {
			summary.skipped = 'no-folder';
			return summary;
		}
		if (this.servers.length === 0) {
			summary.skipped = 'no-servers';
			return summary;
		}

		const albumTracks = db
			.select({
				id: tracks.id,
				title: tracks.title,
				trackNumber: tracks.trackNumber,
				discNumber: tracks.discNumber,
				position: tracks.position
			})
			.from(tracks)
			.where(eq(tracks.albumId, albumId))
			.orderBy(tracks.position)
			.all();

		if (albumTracks.length === 0) {
			summary.skipped = 'no-tracks';
			return summary;
		}
		summary.tracks = albumTracks.length;

		const appFolder = normalizePath(album.path);
		const multiDisc = albumTracks.some((track) => (track.discNumber ?? 1) > 1);
		const stored = storedShortcutPaths(albumId, album.path);
		const artOnDisk = existsSync(join(album.path, ALBUM_ART_FILE));

		for (const server of this.servers) {
			const serverFolder = normalizePath(
				MediaBrowserClient.mapPath(album.path, server.pathMappings)
			);
			const perServer: AlbumStampPerServer = {
				serverId: server.serverId,
				serverName: server.serverName,
				missing: 0,
				unchanged: 0,
				updated: 0,
				artRefreshed: 0
			};

			for (const [index, track] of albumTracks.entries()) {
				const relativePath =
					stored.get(track.id) ??
					join((multiDisc && shortcutDiscFolder(track)) || '', shortcutFileName(track, index));
				const serverPath = normalizePath(join(serverFolder, relativePath));
				const item = server.audioByPath.get(serverPath);

				if (!item) {
					perServer.missing += 1;
					continue;
				}

				const desiredIndex = track.trackNumber ?? index + 1;
				const desiredDisc = track.discNumber ?? 1;
				const matches =
					item.name === track.title &&
					item.indexNumber === desiredIndex &&
					item.parentIndexNumber === desiredDisc &&
					item.album === album.title &&
					item.albumArtists.includes(album.artist);

				if (matches) {
					perServer.unchanged += 1;
					continue;
				}

				const ok = await server.client.updateLibraryItem(item.id, {
					Name: track.title,
					SortName: track.title,
					IndexNumber: desiredIndex,
					ParentIndexNumber: desiredDisc,
					Album: album.title,
					AlbumArtist: album.artist,
					AlbumArtists: [{ Name: album.artist }],
					// Locked so a later metadata refresh cannot take the name back
					// from the filename; the numbers and album survive a refresh
					// on their own, and the nightly pass repairs them if not.
					LockData: true,
					LockedFields: ['Name']
				});
				if (ok) {
					perServer.updated += 1;
					// Keep the snapshot honest for a second album sharing a folder.
					item.name = track.title;
					item.indexNumber = desiredIndex;
					item.parentIndexNumber = desiredDisc;
					item.album = album.title;
					item.albumArtists = [album.artist];
				} else {
					perServer.missing += 1;
				}
			}

			// Art written after the folder was first indexed never arrives on its
			// own: Jellyfin only re-reads images on an explicit image refresh.
			const albumItem = server.albumByPath.get(normalizePath(serverFolder));
			if (albumItem && !albumItem.hasPrimaryImage && artOnDisk) {
				if (await server.client.refreshItemImage(albumItem.id)) {
					perServer.artRefreshed += 1;
					albumItem.hasPrimaryImage = true;
				}
			}

			summary.missing += perServer.missing;
			summary.unchanged += perServer.unchanged;
			summary.updated += perServer.updated;
			summary.servers.push(perServer);
		}

		if (summary.updated > 0 || summary.missing > 0) {
			logger.info(
				{
					albumId,
					folder: appFolder,
					tracks: summary.tracks,
					updated: summary.updated,
					missing: summary.missing
				},
				'[MusicMediaServerItems] Album metadata stamped'
			);
		}

		return summary;
	}
}

/** Convenience for a single album outside a library-wide run. */
export async function stampStreamAlbum(
	albumId: string,
	options: { index?: MediaServerMusicIndex } = {}
): Promise<AlbumStampSummary> {
	const index = options.index ?? (await MediaServerMusicIndex.load());
	return index.stampAlbum(albumId);
}
