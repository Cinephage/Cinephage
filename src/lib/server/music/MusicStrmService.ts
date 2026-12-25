import { mkdir, readdir, stat, unlink, writeFile } from 'node:fs/promises';
import type { Dirent } from 'node:fs';
import { existsSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { parseWebStream } from 'music-metadata';
import { and, eq } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import {
	albums,
	artists,
	libraries,
	libraryRootFolders,
	mediaItems,
	rootFolders,
	trackFiles,
	tracks
} from '#lib/server/db/schema.js';
import { getOwnerStreamingApiKey } from '#lib/server/auth/index.js';
import { getStreamingBaseUrl } from '#lib/server/streaming/index.js';
import { getMediaBrowserNotifier } from '#lib/server/notifications/mediabrowser/MediaBrowserNotifier.js';
import { createChildLogger } from '#lib/logging/index.js';
import { ValidationError } from '#lib/errors/index.js';
import { musicAlbumFolder, musicTrackFileName } from './naming.js';
import { storedShortcutPaths } from './presentation/shortcut-paths.js';
import { musicNamingInfo } from './naming-info.js';
import { namingSettingsService } from '#lib/server/library/naming/NamingSettingsService.js';
import {
	missingShortcutFiles,
	removeAlbumAssets,
	shortcutDiscFolder,
	shortcutFileName,
	writeAlbumAssets
} from './presentation/album-assets.js';
import { stampStreamAlbum } from './presentation/media-server-items.js';

const logger = createChildLogger({ module: 'MusicStrmService', logDomain: 'system' });

/** Waits between metadata-stamp attempts, from the notifier firing onwards. */
const STAMP_RETRY_DELAYS_MS = [15_000, 60_000, 180_000];
/** A probe that hasn't found the container header by then is reading a slow
 *  or dead provider - better to fall back than hang a background pass on it. */
const PROBE_TIMEOUT_MS = 8_000;

/** A pending timer must not keep the process alive at shutdown. */
function delay(ms: number): Promise<void> {
	return new Promise((resolve) => {
		const timer = setTimeout(resolve, ms);
		timer.unref?.();
	});
}

export interface AlbumShortcutResult {
	folder: string | null;
	written: number;
	error?: string;
}

/**
 * What the grabbed release is, known from the search candidate rather than a
 * local decode - there is no audio on disk for a `.strm` to probe. A repair
 * pass that has no candidate of its own carries these fields forward from
 * whatever a previous write already recorded, instead of blanking them.
 */
export interface StrmQuality {
	format?: string | null;
	bitrateKbps?: number | null;
	bitDepth?: number | null;
	sampleRateHz?: number | null;
}

interface AlbumRow {
	id: string;
	title: string;
	year: number | null;
	mbid: string | null;
	releaseMbid: string | null;
	path: string | null;
	hasFile: boolean | null;
	rootFolderId: string | null;
	libraryId: string | null;
	mediaItemId: string;
	artist: string;
}

/**
 * Writing the media-server side of a stream-backed album.
 *
 * Cinephage does not play anything. For an album it cannot own, it writes one
 * `.strm` shortcut per track - the same contract the movie streamer profile
 * already uses - and tells the media servers the folder changed. Jellyfin 12.4
 * indexes these as tracks but only plays them with an audio-shortcut plugin;
 * Emby resolves audio `.strm` natively. Either way the file the server plays is
 * Cinephage's track endpoint, which resolves the source on demand.
 *
 * Owned albums are skipped: their real files already play, and writing
 * shortcuts beside them would duplicate every track in the library.
 */
/**
 * Builds the URL a music shortcut contains. The `cp_*` query values are a
 * contract with the Cinephage Jellyfin plugin: it uses them to shape the first
 * play as a finite, seekable stream instead of waiting for Jellyfin's probe.
 */
export function buildShortcutUrl(
	baseUrl: string,
	trackId: string,
	apiKey: string,
	duration: number | null
): string {
	const params = [`api_key=${encodeURIComponent(apiKey)}`];
	if (duration && duration > 0) {
		params.push(`cp_duration=${duration}`, 'cp_container=m4a', 'cp_codec=aac');
	}

	return `${baseUrl}/api/streaming/music/track/${trackId}/stream?${params.join('&')}`;
}

/** The release-title guess (parse-release.ts) answers 'unknown' rather than
 *  nothing when it can't tell - treat that the same as absent so it falls
 *  through to a probe/hint instead of being stored and shown as a fact. */
function normalizeFormat(format: string | null | undefined): string | null {
	return format && format !== 'unknown' ? format : null;
}

/**
 * The Jellyfin-plugin seek hint already baked into a track's own shortcut URL
 * (`cp_container=m4a&cp_codec=aac`) - the weakest signal, used only once a
 * real probe has also come back empty.
 */
function fallbackFormatFromShortcutHint(duration: number | null): string | null {
	return duration && duration > 0 ? 'AAC' : null;
}

/**
 * A real decode of the track's own shortcut URL - the strongest signal
 * available for a stream-backed track, since there is no local file to read
 * tags from. Stops reading as soon as the container/codec header is parsed;
 * `parseWebStream` never pulls the rest of the body.
 */
async function probeStreamQuality(url: string): Promise<StrmQuality | null> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
	try {
		const response = await fetch(url, { signal: controller.signal });
		if (!response.ok || !response.body) return null;
		const { format } = await parseWebStream(response.body, undefined, {
			duration: false,
			skipCovers: true
		});
		const probedFormat = normalizeFormat(format.container ?? format.codec ?? null);
		if (!probedFormat) return null;
		return {
			format: probedFormat,
			bitrateKbps: format.bitrate ? Math.round(format.bitrate / 1000) : null,
			bitDepth: format.bitsPerSample ?? null,
			sampleRateHz: format.sampleRate ?? null
		};
	} catch {
		return null;
	} finally {
		clearTimeout(timer);
		controller.abort();
	}
}

export class MusicStrmService {
	/**
	 * A track keeps the shortcut it already has, under whatever name. A new one
	 * is named from the track format, like a downloaded file.
	 */
	private shortcutPaths(
		albumId: string,
		folder: string,
		albumTracks: { id: string }[],
		multiDisc: boolean
	): Map<string, string> {
		const stored = storedShortcutPaths(albumId, folder);
		const rows = db
			.select({ album: albums, artist: artists, track: tracks })
			.from(tracks)
			.innerJoin(albums, eq(tracks.albumId, albums.id))
			.innerJoin(artists, eq(albums.artistId, artists.id))
			.where(eq(tracks.albumId, albumId))
			.all();
		const rowById = new Map(rows.map((row) => [row.track.id, row]));
		const config = namingSettingsService.getConfigSync();
		const claimed = new Set(stored.values());
		const paths = new Map<string, string>();

		for (const [index, { id }] of albumTracks.entries()) {
			const existing = stored.get(id);
			if (existing) {
				paths.set(id, existing);
				continue;
			}

			const { album, artist, track } = rowById.get(id)!;
			const discFolder = (multiDisc && shortcutDiscFolder(track)) || '';
			const fixed = join(discFolder, shortcutFileName(track, index));
			const name = musicTrackFileName(
				musicNamingInfo(album, artist, track, { multiDisc }),
				'.strm',
				config
			);
			const templated = name ? join(discFolder, name) : fixed;
			// An unindexed shortcut already on disk is reused, not duplicated, and
			// a format that names two tracks alike must not overwrite one.
			const relativePath =
				existsSync(join(folder, fixed)) || claimed.has(templated) ? fixed : templated;
			claimed.add(relativePath);
			paths.set(id, relativePath);
		}
		return paths;
	}

	/** The folder a download of this album would use, so both share one. */
	private defaultAlbumFolder(albumId: string): string {
		const row = db
			.select({ album: albums, artist: artists })
			.from(albums)
			.innerJoin(artists, eq(albums.artistId, artists.id))
			.where(eq(albums.id, albumId))
			.get()!;
		return musicAlbumFolder(
			musicNamingInfo(row.album, row.artist),
			namingSettingsService.getConfigSync()
		);
	}

	async writeAlbumShortcuts(albumId: string, quality?: StrmQuality): Promise<AlbumShortcutResult> {
		const album = db
			.select({
				id: albums.id,
				title: albums.title,
				year: albums.year,
				mbid: albums.mbid,
				releaseMbid: albums.releaseMbid,
				path: albums.path,
				hasFile: albums.hasFile,
				rootFolderId: albums.rootFolderId,
				libraryId: albums.libraryId,
				mediaItemId: albums.mediaItemId,
				artist: artists.name
			})
			.from(albums)
			.innerJoin(artists, eq(albums.artistId, artists.id))
			.where(eq(albums.id, albumId))
			.get();

		if (!album) return { folder: null, written: 0, error: 'Album not found' };
		if (album.hasFile) return { folder: album.path, written: 0 };

		const rootPath = this.resolveRootPath(album);
		if (!rootPath) {
			return {
				folder: null,
				written: 0,
				error: 'No root folder configured for this album'
			};
		}

		const apiKey = await getOwnerStreamingApiKey();
		if (!apiKey) {
			return { folder: null, written: 0, error: 'No streaming API key available' };
		}

		const folder =
			album.path && album.path.length > 0
				? album.path
				: join(rootPath, this.defaultAlbumFolder(albumId));

		await mkdir(folder, { recursive: true });

		const baseUrl = await getStreamingBaseUrl('');
		if (!baseUrl) {
			throw new ValidationError('Set the streaming base URL before creating stream shortcuts');
		}
		const albumTracks = db
			.select({
				id: tracks.id,
				title: tracks.title,
				trackNumber: tracks.trackNumber,
				discNumber: tracks.discNumber,
				position: tracks.position,
				duration: tracks.duration
			})
			.from(tracks)
			.where(eq(tracks.albumId, albumId))
			.orderBy(tracks.position)
			.all();

		const multiDisc = albumTracks.some((track) => (track.discNumber ?? 1) > 1);
		let written = 0;
		const needsProbe: { id: string; relativePath: string; duration: number | null }[] = [];

		const paths = this.shortcutPaths(albumId, folder, albumTracks, multiDisc);

		for (const track of albumTracks) {
			const relativePath = paths.get(track.id)!;
			const filePath = join(folder, relativePath);
			await mkdir(dirname(filePath), { recursive: true });

			const url = buildShortcutUrl(baseUrl, track.id, apiKey, track.duration ?? null);
			await writeFile(filePath, `${url}\n`, 'utf8');
			written += 1;

			const { size } = await stat(filePath);
			const previous = quality
				? null
				: db
						.select({
							format: trackFiles.format,
							bitrateKbps: trackFiles.bitrateKbps,
							bitDepth: trackFiles.bitDepth,
							sampleRateHz: trackFiles.sampleRateHz
						})
						.from(trackFiles)
						.where(and(eq(trackFiles.albumId, albumId), eq(trackFiles.relativePath, relativePath)))
						.get();
			const resolvedFormat = normalizeFormat(quality?.format) ?? normalizeFormat(previous?.format);
			const values = {
				albumId,
				trackId: track.id,
				relativePath,
				sizeBytes: size,
				format: resolvedFormat,
				bitrateKbps: quality?.bitrateKbps ?? previous?.bitrateKbps ?? null,
				bitDepth: quality?.bitDepth ?? previous?.bitDepth ?? null,
				sampleRateHz: quality?.sampleRateHz ?? previous?.sampleRateHz ?? null,
				channels: null,
				duration: track.duration ?? null
			};
			db.insert(trackFiles)
				.values(values)
				.onConflictDoUpdate({ target: [trackFiles.albumId, trackFiles.relativePath], set: values })
				.run();

			if (!resolvedFormat) {
				needsProbe.push({ id: track.id, relativePath, duration: track.duration ?? null });
			}
		}

		// Art and album artist travel as files: a shortcut carries no tags, and an
		// album with no artist never reaches the artist pages.
		try {
			const assets = await writeAlbumAssets({
				folder,
				title: album.title,
				artist: album.artist,
				year: album.year,
				releaseGroupMbid: album.mbid,
				releaseMbid: album.releaseMbid
			});
			logger.info({ albumId, ...assets }, '[MusicStrm] Album assets written');
		} catch (error) {
			logger.warn(
				{ albumId, err: error instanceof Error ? error.message : String(error) },
				'[MusicStrm] Album assets skipped'
			);
		}

		db.update(albums).set({ path: folder }).where(eq(albums.id, albumId)).run();
		if (album.mediaItemId) {
			db.update(mediaItems).set({ path: folder }).where(eq(mediaItems.id, album.mediaItemId)).run();
		}

		getMediaBrowserNotifier().queueUpdate(folder, 'Created', 'import');
		this.scheduleMetadataStamp(albumId);
		if (needsProbe.length > 0) this.scheduleQualityProbe(albumId, baseUrl, apiKey, needsProbe);

		logger.info({ albumId, folder, written, multiDisc }, '[MusicStrm] Album shortcuts written');

		return { folder, written };
	}

	/**
	 * Rewrite an album's shortcuts when the folder is missing any of them.
	 *
	 * A hole is otherwise invisible: the album page and the media server both
	 * render one track fewer than the album has, with nothing saying why.
	 * Returns the number of files written (0 when the folder is complete).
	 */
	async repairAlbumShortcuts(albumId: string): Promise<number> {
		const album = db.select({ path: albums.path }).from(albums).where(eq(albums.id, albumId)).get();

		if (!album?.path) return 0;

		const albumTracks = db
			.select({
				id: tracks.id,
				title: tracks.title,
				trackNumber: tracks.trackNumber,
				discNumber: tracks.discNumber
			})
			.from(tracks)
			.where(eq(tracks.albumId, albumId))
			.orderBy(tracks.position)
			.all();

		const stored = storedShortcutPaths(albumId, album.path);
		const missing = await missingShortcutFiles(
			album.path,
			albumTracks.map((track) => ({ ...track, shortcutPath: stored.get(track.id) }))
		);
		if (missing.length === 0) return 0;

		const result = await this.writeAlbumShortcuts(albumId);
		logger.info(
			{ albumId, missing: missing.length, written: result.written },
			'[MusicStrm] Missing shortcuts rewritten'
		);
		return result.written;
	}

	/** Remove the shortcuts for an album that now has real files. */
	async removeAlbumShortcuts(albumId: string): Promise<number> {
		const album = db.select({ path: albums.path }).from(albums).where(eq(albums.id, albumId)).get();

		if (!album?.path) return 0;
		const removed = await this.removeShortcutsInFolder(album.path, albumId);
		await removeAlbumAssets(album.path);
		return removed;
	}

	/**
	 * Remove every `.strm` in a folder (including Disc N subfolders), and the
	 * `trackFiles` row {@link writeAlbumShortcuts} recorded for each - otherwise
	 * a stale placeholder row would keep counting towards the album's size
	 * after the real import replaces it under a different file name.
	 */
	async removeShortcutsInFolder(
		folder: string,
		albumId?: string,
		rootFolder: string = folder
	): Promise<number> {
		let entries: Dirent[];
		try {
			entries = await readdir(folder, { withFileTypes: true });
		} catch {
			return 0;
		}

		let removed = 0;
		for (const entry of entries) {
			const name = entry.name;
			if (entry.isDirectory() && /^(cd|disc|disk)[\s._-]*\d+$/i.test(name)) {
				removed += await this.removeShortcutsInFolder(join(folder, name), albumId, rootFolder);
				continue;
			}
			if (!entry.isFile() || !name.toLowerCase().endsWith('.strm')) continue;
			try {
				await unlink(join(folder, name));
				removed += 1;
				if (albumId) {
					db.delete(trackFiles)
						.where(
							and(
								eq(trackFiles.albumId, albumId),
								eq(trackFiles.relativePath, relative(rootFolder, join(folder, name)))
							)
						)
						.run();
				}
			} catch (error) {
				logger.warn(
					{ folder, name, err: error instanceof Error ? error.message : String(error) },
					'[MusicStrm] Could not remove shortcut'
				);
			}
		}

		if (removed > 0) {
			getMediaBrowserNotifier().queueUpdate(folder, 'Modified', 'import');
			logger.info({ folder, removed }, '[MusicStrm] Shortcuts removed');
		}
		return removed;
	}

	/**
	 * Jellyfin scans the folder asynchronously after the notifier fires, so the
	 * first attempt usually finds nothing to stamp. Retried inside the process
	 * for a few minutes; whatever is still missing is repaired by the stream
	 * pass, which walks the same albums every day.
	 */
	private scheduleMetadataStamp(albumId: string): void {
		if (process.env.VITEST || process.env.NODE_ENV === 'test') return;

		void (async () => {
			for (const waitMs of STAMP_RETRY_DELAYS_MS) {
				await delay(waitMs);
				try {
					const summary = await stampStreamAlbum(albumId);
					if (summary.missing === 0) return;
				} catch (error) {
					logger.warn(
						{ albumId, err: error instanceof Error ? error.message : String(error) },
						'[MusicStrm] Media server metadata stamp failed'
					);
				}
			}
		})();
	}

	/**
	 * Fills in the tracks `writeAlbumShortcuts` had no confident format for, by
	 * decoding each one's own shortcut URL live - run after the grab returns so
	 * a slow or dead provider never holds up the response. Falls back to the
	 * Jellyfin-plugin seek hint only once the probe itself comes back empty.
	 */
	private scheduleQualityProbe(
		albumId: string,
		baseUrl: string,
		apiKey: string,
		tracks: { id: string; relativePath: string; duration: number | null }[]
	): void {
		if (process.env.VITEST || process.env.NODE_ENV === 'test') return;

		void (async () => {
			for (const track of tracks) {
				const url = buildShortcutUrl(baseUrl, track.id, apiKey, track.duration);
				const probed = await probeStreamQuality(url);
				const format = probed?.format ?? fallbackFormatFromShortcutHint(track.duration);
				if (!format) continue;

				db.update(trackFiles)
					.set({
						format,
						bitrateKbps: probed?.bitrateKbps ?? null,
						bitDepth: probed?.bitDepth ?? null,
						sampleRateHz: probed?.sampleRateHz ?? null
					})
					.where(
						and(eq(trackFiles.albumId, albumId), eq(trackFiles.relativePath, track.relativePath))
					)
					.run();
			}
		})();
	}

	private resolveRootPath(album: AlbumRow): string | null {
		if (album.rootFolderId) {
			const row = db
				.select({ path: rootFolders.path })
				.from(rootFolders)
				.where(eq(rootFolders.id, album.rootFolderId))
				.get();
			if (row?.path) return row.path;
		}

		if (album.libraryId) {
			const library = db
				.select({ defaultRootFolderId: libraries.defaultRootFolderId })
				.from(libraries)
				.where(eq(libraries.id, album.libraryId))
				.get();

			if (library?.defaultRootFolderId) {
				const row = db
					.select({ path: rootFolders.path })
					.from(rootFolders)
					.where(eq(rootFolders.id, library.defaultRootFolderId))
					.get();
				if (row?.path) return row.path;
			}

			const linked = db
				.select({ path: rootFolders.path })
				.from(libraryRootFolders)
				.innerJoin(rootFolders, eq(libraryRootFolders.rootFolderId, rootFolders.id))
				.where(eq(libraryRootFolders.libraryId, album.libraryId))
				.limit(1)
				.get();
			if (linked?.path) return linked.path;
		}

		return null;
	}
}

export const musicStrmService = new MusicStrmService();
