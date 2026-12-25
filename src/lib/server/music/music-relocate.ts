/**
 * Moving music between root folders, and repointing a folder renamed on disk.
 * Same rules as the movie and series edit dialogs: changing the root folder
 * moves the files, changing the folder name only updates where to look.
 *
 * An album stores its full folder path. An artist has none of its own: its
 * folder is whatever first segment all of its albums share under its root.
 */

import { existsSync } from 'node:fs';
import { rmdir, stat } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { eq } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import {
	albums,
	artists,
	mediaItems,
	rootFolders,
	trackFiles,
	unmatchedFiles
} from '#lib/server/db/schema.js';
import { NotFoundError, ValidationError } from '#lib/errors/index.js';
import { moveDirectoryWithinRoots } from '#lib/server/filesystem/move-helpers.js';
import { getLibraryEntityService } from '#lib/server/library/LibraryEntityService.js';
import { getMediaBrowserNotifier } from '#lib/server/notifications/mediabrowser/index.js';
import { collectAudioFiles } from './audio-folder.js';
import { reconcileRemovedFiles } from './MusicDiskScan.js';
import { musicImportService } from './MusicImportService.js';
import { invalidatePageCache } from './pageCache.js';
import type { MusicLocation } from '#lib/types/music-location.js';

export type MusicMoveKind = 'album' | 'artist';

export interface MusicLocationPatch {
	rootFolderId?: string;
	moveFilesOnRootChange?: boolean;
	/** Folder relative to the root folder. */
	folderPath?: string;
}

export interface MusicMoveRequest {
	mediaType: MusicMoveKind;
	mediaId: string;
	mediaTitle: string;
	relativePath: string;
	sourceRootFolderId: string;
	destinationRootFolderId: string;
}

type AlbumRow = typeof albums.$inferSelect;
type RootRow = typeof rootFolders.$inferSelect;

interface MoveUnit {
	root: RootRow;
	relativePath: string;
}

const isUnder = (path: string, folder: string) => path === folder || path.startsWith(folder + sep);

function rootsById(): Map<string, RootRow> {
	return new Map(
		db
			.select()
			.from(rootFolders)
			.all()
			.map((root) => [root.id, root])
	);
}

/** The album folder relative to its root, or null when it is not inside it. */
function folderInRoot(album: AlbumRow, roots: Map<string, RootRow>): string | null {
	const root = album.rootFolderId ? roots.get(album.rootFolderId) : undefined;
	if (!root || !album.path) return null;
	const rest = relative(resolve(root.path), resolve(album.path));
	return rest && rest !== '..' && !rest.startsWith(`..${sep}`) ? rest : null;
}

function hasFiles(album: AlbumRow): boolean {
	if (album.hasFile) return true;
	// Stream albums own `.strm` rows without counting as having a file.
	return Boolean(
		db.select({ id: trackFiles.id }).from(trackFiles).where(eq(trackFiles.albumId, album.id)).get()
	);
}

function load(kind: MusicMoveKind, id: string) {
	if (kind === 'album') {
		const album = db.select().from(albums).where(eq(albums.id, id)).get();
		if (!album) throw new NotFoundError('Album', id);
		return { title: album.title, rootFolderId: album.rootFolderId, albums: [album] };
	}
	const artist = db.select().from(artists).where(eq(artists.id, id)).get();
	if (!artist) throw new NotFoundError('Artist', id);
	const owned = db.select().from(albums).where(eq(albums.artistId, id)).all();
	return {
		title: artist.name,
		rootFolderId: artist.rootFolderId ?? owned.find((a) => a.rootFolderId)?.rootFolderId ?? null,
		albums: owned
	};
}

function artistFolderName(
	rootFolderId: string | null,
	owned: AlbumRow[],
	roots: Map<string, RootRow>
): string | null {
	const folders = owned
		.filter((album) => album.rootFolderId === rootFolderId && album.path)
		.map((album) => folderInRoot(album, roots)?.split(sep));
	const first = folders[0]?.[0];
	return first && folders.every((parts) => parts && parts.length > 1 && parts[0] === first)
		? first
		: null;
}

export function describeMusicLocation(kind: MusicMoveKind, id: string): MusicLocation {
	const item = load(kind, id);
	const roots = rootsById();
	return {
		rootFolderId: item.rootFolderId,
		folderName:
			kind === 'album'
				? folderInRoot(item.albums[0], roots)
				: artistFolderName(item.rootFolderId, item.albums, roots),
		hasFiles: item.albums.some(hasFiles)
	};
}

export function listMusicRootFolders() {
	return db
		.select({
			id: rootFolders.id,
			name: rootFolders.name,
			path: rootFolders.path,
			mediaType: rootFolders.mediaType,
			isDefault: rootFolders.isDefault,
			readOnly: rootFolders.readOnly,
			freeSpaceBytes: rootFolders.freeSpaceBytes
		})
		.from(rootFolders)
		.where(eq(rootFolders.mediaType, 'music'))
		.all();
}

/** The folders a move has to relocate, refusing anything that would take other albums along. */
function planMove(kind: MusicMoveKind, id: string, destination: RootRow): MoveUnit[] {
	const item = load(kind, id);
	const roots = rootsById();
	const own = new Set(item.albums.map((album) => album.id));
	const others = db
		.select({ id: albums.id, path: albums.path })
		.from(albums)
		.all()
		.filter((album) => !own.has(album.id) && album.path);

	const moving = item.albums.filter(
		(album) => album.rootFolderId !== destination.id && hasFiles(album)
	);
	const units = moving.map((album) => {
		const relativePath = folderInRoot(album, roots);
		if (!relativePath) {
			throw new ValidationError(`"${album.title}" has files outside its root folder`);
		}
		return { root: roots.get(album.rootFolderId!)!, relativePath };
	});

	// One rename of the artist folder keeps the artist artwork with its albums.
	const artistFolder =
		kind === 'artist' ? artistFolderName(item.rootFolderId, item.albums, roots) : null;
	const artistRoot = item.rootFolderId ? roots.get(item.rootFolderId) : undefined;
	if (
		artistFolder &&
		artistRoot &&
		units.length > 0 &&
		moving.every((album) => album.rootFolderId === artistRoot.id) &&
		!others.some((album) => isUnder(album.path!, join(artistRoot.path, artistFolder))) &&
		!existsSync(join(destination.path, artistFolder))
	) {
		units.splice(0, units.length, { root: artistRoot, relativePath: artistFolder });
	}

	const unique = units.filter(
		(unit, index) =>
			units.findIndex(
				(other) => other.root.id === unit.root.id && other.relativePath === unit.relativePath
			) === index
	);
	const targets = new Set<string>();
	for (const { root, relativePath } of unique) {
		const source = join(root.path, relativePath);
		const target = join(destination.path, relativePath);
		if (root.readOnly) throw new ValidationError(`Cannot move files out of read-only ${root.path}`);
		if (others.some((album) => isUnder(album.path!, source))) {
			throw new ValidationError(`${source} also holds another album, so it cannot be moved`);
		}
		if (!existsSync(source)) throw new ValidationError(`Folder does not exist on disk: ${source}`);
		if (existsSync(target) || targets.has(target)) {
			throw new ValidationError(`Destination folder already exists: ${target}`);
		}
		targets.add(target);
	}
	return unique;
}

/** Point every record under `source` at `target`. */
function rewritePaths(source: string, target: string, rootFolderId: string, libraryId: string) {
	const moved = (path: string) => target + path.slice(source.length);
	for (const album of db.select().from(albums).all()) {
		if (!album.path || !isUnder(album.path, source)) continue;
		db.update(albums)
			.set({ path: moved(album.path), rootFolderId, libraryId })
			.where(eq(albums.id, album.id))
			.run();
		db.update(mediaItems)
			.set({ rootFolderId, libraryId })
			.where(eq(mediaItems.id, album.mediaItemId))
			.run();
	}
	for (const row of db.select().from(unmatchedFiles).all()) {
		if (!isUnder(row.path, source)) continue;
		db.update(unmatchedFiles)
			.set({ path: moved(row.path), rootFolderId })
			.where(eq(unmatchedFiles.id, row.id))
			.run();
	}
}

/** Record the new root on the artist, and on albums with nothing on disk to move. */
function assignRoot(kind: MusicMoveKind, id: string, rootFolderId: string, libraryId: string) {
	for (const album of load(kind, id).albums) {
		if (album.rootFolderId === rootFolderId) continue;
		db.update(albums)
			.set({ rootFolderId, libraryId, path: null })
			.where(eq(albums.id, album.id))
			.run();
		db.update(mediaItems)
			.set({ rootFolderId, libraryId })
			.where(eq(mediaItems.id, album.mediaItemId))
			.run();
	}
	if (kind === 'artist') {
		db.update(artists).set({ rootFolderId, libraryId }).where(eq(artists.id, id)).run();
	}
}

/** The background half of a root change; the caller holds the library lock. */
export async function moveMusicFolders(request: MusicMoveRequest) {
	const destination = rootsById().get(request.destinationRootFolderId);
	if (!destination) throw new Error('Destination root folder is missing');
	if (destination.readOnly) throw new Error('Cannot move media to read-only root folder');
	const library = await getLibraryEntityService().resolveOwningLibraryForRootFolder(
		destination.id,
		'music'
	);
	const units = planMove(request.mediaType, request.mediaId, destination);

	let result = { sourcePath: '', destPath: destination.path, mode: 'noop' as string };
	for (const { root, relativePath } of units) {
		const moved = await moveDirectoryWithinRoots(root.path, relativePath, destination.path);
		// Recorded per folder, so a later failure leaves the finished ones correct.
		rewritePaths(moved.sourcePath, moved.destPath, destination.id, library.id);
		const notifier = getMediaBrowserNotifier();
		notifier.queueUpdate(moved.sourcePath, 'Deleted', 'rename');
		notifier.queueUpdate(moved.destPath, 'Modified', 'rename');
		// The artist folder an album left behind, if nothing else is in it.
		const parent = dirname(moved.sourcePath);
		if (resolve(parent) !== resolve(root.path)) await rmdir(parent).catch(() => undefined);
		result = moved;
	}
	assignRoot(request.mediaType, request.mediaId, destination.id, library.id);
	invalidatePageCache();
	return result;
}

async function changeRoot(
	kind: MusicMoveKind,
	id: string,
	patch: MusicLocationPatch & { rootFolderId: string }
): Promise<MusicMoveRequest | null> {
	const destination = rootsById().get(patch.rootFolderId);
	if (destination?.mediaType !== 'music') throw new ValidationError('Choose a music root folder');
	const library = await getLibraryEntityService().resolveOwningLibraryForRootFolder(
		destination.id,
		'music'
	);
	const item = load(kind, id);

	if (!item.albums.some(hasFiles)) {
		assignRoot(kind, id, destination.id, library.id);
		return null;
	}
	if (patch.moveFilesOnRootChange !== true) {
		throw new ValidationError(
			'This already has files. Enable "Move existing files to new root folder" to change its root folder.'
		);
	}
	if (destination.readOnly) throw new ValidationError('Cannot move media to read-only root folder');
	// Planned now so a conflict is reported in the dialog, and again when the move runs.
	planMove(kind, id, destination);
	return {
		mediaType: kind,
		mediaId: id,
		mediaTitle: item.title,
		relativePath: '',
		sourceRootFolderId: item.rootFolderId ?? destination.id,
		destinationRootFolderId: destination.id
	};
}

async function changeFolder(kind: MusicMoveKind, id: string, folderPath: string) {
	const item = load(kind, id);
	const roots = rootsById();
	const root = item.rootFolderId ? roots.get(item.rootFolderId) : undefined;
	if (!root) throw new ValidationError('Set a root folder first');
	const current =
		kind === 'album'
			? folderInRoot(item.albums[0], roots)
			: artistFolderName(root.id, item.albums, roots);
	const target = resolve(root.path, folderPath.trim());
	if (!target.startsWith(resolve(root.path) + sep)) {
		throw new ValidationError('Folder must be within the root folder');
	}
	const exists = async (path: string) => (await stat(path).catch(() => null))?.isDirectory();

	const source = current ? join(root.path, current) : null;
	const changes =
		kind === 'album'
			? [{ album: item.albums[0], folder: target }]
			: item.albums
					.filter((album) => source && album.path && isUnder(album.path, source))
					.map((album) => ({ album, folder: target + album.path!.slice(source!.length) }));
	if (changes.length === 0) throw new ValidationError('This artist has no folder to change');

	// Everything is checked before anything is written.
	const taken = db.select({ id: albums.id, path: albums.path }).from(albums).all();
	for (const { album, folder } of changes) {
		if (!(await exists(folder))) {
			throw new ValidationError(`Folder does not exist on disk: ${folder}`);
		}
		if (taken.some((other) => other.id !== album.id && other.path === folder)) {
			throw new ValidationError(`Another album already uses ${folder}`);
		}
		const indexed = db
			.select({ relativePath: trackFiles.relativePath })
			.from(trackFiles)
			.where(eq(trackFiles.albumId, album.id))
			.all();
		if (
			indexed.length > 0 &&
			!indexed.some((row) => existsSync(join(folder, row.relativePath))) &&
			(await collectAudioFiles(folder)).length === 0
		) {
			throw new ValidationError(`No audio files found under ${folder}`);
		}
	}

	for (const { album, folder } of changes) {
		db.update(albums).set({ path: folder }).where(eq(albums.id, album.id)).run();
	}
	// Forget files the new folder does not have, then index the ones it adds.
	reconcileRemovedFiles(root.id);
	for (const { album, folder } of changes) {
		const known = new Set(
			db
				.select({ relativePath: trackFiles.relativePath })
				.from(trackFiles)
				.where(eq(trackFiles.albumId, album.id))
				.all()
				.map((row) => join(folder, row.relativePath))
		);
		const added = (await collectAudioFiles(folder))
			.map((file) => file.absolutePath)
			.filter((path) => !known.has(path));
		if (added.length > 0) {
			await musicImportService.adoptFolder(album.id, folder, {
				rootFolderId: root.id,
				only: new Set(added)
			});
		}
		getMediaBrowserNotifier().queueUpdate(folder, 'Modified', 'rename');
	}
}

/**
 * Apply the location part of an edit. Returns the move to queue when files have
 * to travel; everything else is done by the time this resolves.
 */
export async function updateMusicLocation(
	kind: MusicMoveKind,
	id: string,
	patch: MusicLocationPatch
): Promise<MusicMoveRequest | null> {
	const rootChanged =
		patch.rootFolderId !== undefined && patch.rootFolderId !== load(kind, id).rootFolderId;
	if (rootChanged && patch.folderPath !== undefined) {
		throw new ValidationError('Change the root folder or the folder name, not both at once');
	}
	let move: MusicMoveRequest | null = null;
	if (rootChanged) {
		move = await changeRoot(kind, id, { ...patch, rootFolderId: patch.rootFolderId! });
	} else if (patch.folderPath !== undefined) {
		await changeFolder(kind, id, patch.folderPath);
	}
	invalidatePageCache();
	return move;
}
