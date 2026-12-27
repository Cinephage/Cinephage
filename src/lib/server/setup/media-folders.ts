/** Proposes and creates the library folders of a new install. */

import { readdir, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { getRootFolderService } from '#lib/server/downloadClients/RootFolderService.js';
import { ensureMediaDirectory } from '#lib/server/filesystem/mkdir-helpers.js';
import { invalidateRootFolderPathCache, isPathAllowed } from '#lib/server/filesystem/path-guard.js';
import { libraryMediaEvents } from '#lib/server/library/LibraryMediaEvents.js';
import { createChildLogger } from '#lib/logging/index.js';
import {
	SETUP_FOLDER_KINDS,
	type SetupFolderKind,
	type SetupFolderRequest,
	type SetupFolderResult,
	type SetupFolderSuggestion
} from '#lib/setup/types.js';
import type { RootFolder } from '#lib/types/downloadClient.js';
import { readStackFile } from './stack-file.js';

const logger = createChildLogger({ module: 'SetupMediaFolders', logDomain: 'system' });

interface FolderKind {
	name: string;
	mediaType: RootFolder['mediaType'];
	mediaSubType: RootFolder['mediaSubType'];
	/** Folder created when none of the usual names is there. */
	directory: string;
	/** Names people already use for it, in the languages of the interface. */
	knownNames: RegExp;
	recommended: boolean;
}

const FOLDER_KINDS: Record<SetupFolderKind, FolderKind> = {
	movies: {
		name: 'Movies',
		mediaType: 'movie',
		mediaSubType: 'standard',
		directory: 'movies',
		knownNames: /^(movies?|films?|filme|pel[ií]culas|фильмы)$/i,
		recommended: true
	},
	series: {
		name: 'TV Shows',
		mediaType: 'tv',
		mediaSubType: 'standard',
		directory: 'tv',
		knownNames: /^(tv|tv[ ._-]?(shows?|series)|series?|s[ée]ries|shows?|serien|сериалы)$/i,
		recommended: true
	},
	'anime-movies': {
		name: 'Anime Movies',
		mediaType: 'movie',
		mediaSubType: 'anime',
		directory: 'anime-movies',
		knownNames: /^anime[ ._-]?(movies?|films?)$/i,
		recommended: false
	},
	'anime-series': {
		name: 'Anime Series',
		mediaType: 'tv',
		mediaSubType: 'anime',
		directory: 'anime',
		knownNames: /^animes?([ ._-]?(tv|series|shows?))?$/i,
		recommended: false
	},
	music: {
		name: 'Music',
		mediaType: 'music',
		mediaSubType: 'standard',
		directory: 'music',
		knownNames: /^(music|musique|musik|m[úu]sica|музыка)$/i,
		recommended: false
	}
};

/** Mount points of the documented container setups, most specific first. */
const USUAL_MEDIA_ROOTS = ['/data/media', '/media', '/data', '/mnt/media'];

async function isDirectory(path: string): Promise<boolean> {
	try {
		return (await stat(path)).isDirectory();
	} catch {
		return false;
	}
}

async function findMediaRoot(): Promise<string | null> {
	const stack = await readStackFile();
	// The installer's folder is proposed even before it exists: it gets created.
	if (stack) return stack.mediaRoot;
	for (const candidate of USUAL_MEDIA_ROOTS) {
		if (await isDirectory(candidate)) return candidate;
	}
	return null;
}

async function listDirectories(path: string): Promise<string[]> {
	try {
		const entries = await readdir(path, { withFileTypes: true });
		return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
	} catch {
		return [];
	}
}

export async function suggestFolders(): Promise<SetupFolderSuggestion[]> {
	const [root, existing] = await Promise.all([
		findMediaRoot(),
		getRootFolderService().getFolders()
	]);
	const directories = root ? await listDirectories(root) : [];

	return SETUP_FOLDER_KINDS.map((kind) => {
		const { mediaType, mediaSubType, directory, knownNames, recommended } = FOLDER_KINDS[kind];
		const configured = existing.find(
			(folder) => folder.mediaType === mediaType && folder.mediaSubType === mediaSubType
		);
		if (configured) {
			return { kind, path: configured.path, exists: true, recommended, configured: true };
		}
		const known = directories.find((name) => knownNames.test(name));
		return {
			kind,
			path: root ? join(root, known ?? directory) : '',
			exists: known !== undefined,
			// Someone who already keeps a folder of this kind wants it in the library.
			recommended: recommended || known !== undefined,
			configured: false
		};
	});
}

async function createOne(request: SetupFolderRequest): Promise<SetupFolderResult> {
	const { kind, monitorFound } = request;
	const path = resolve(request.path);
	const { name, mediaType, mediaSubType } = FOLDER_KINDS[kind];

	if (!(await isPathAllowed(path))) return { kind, path, success: false, error: 'forbidden' };

	const service = getRootFolderService();
	const sameFolder = (await service.getFolders()).find(
		(folder) =>
			resolve(folder.path) === path &&
			folder.mediaType === mediaType &&
			folder.mediaSubType === mediaSubType
	);
	// Going back a step and forward again must not fail on what is already done.
	if (sameFolder) return { kind, path, success: true };

	try {
		await ensureMediaDirectory(path);
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		return { kind, path, success: false, error: 'not-writable', detail };
	}

	const validation = await service.validatePath(path);
	if (!validation.valid) {
		return {
			kind,
			path,
			success: false,
			error: validation.writable ? 'overlap' : 'not-writable',
			detail: validation.error
		};
	}

	try {
		const { folder } = await service.createFolder({
			name,
			path,
			mediaType,
			mediaSubType,
			// Set from the start: the first scan begins as soon as the folder is added.
			defaultMonitored: monitorFound
		});
		invalidateRootFolderPathCache();
		libraryMediaEvents.emitLibraryDataChanged({
			source: 'root-folder',
			reason: 'root-folder-created',
			entityId: folder.id
		});
		return { kind, path, success: true };
	} catch (error) {
		logger.error({ err: error, path }, 'Could not add the folder to the library');
		const detail = error instanceof Error ? error.message : String(error);
		return { kind, path, success: false, error: 'failed', detail };
	}
}

export async function createFolders(folders: SetupFolderRequest[]): Promise<SetupFolderResult[]> {
	const results: SetupFolderResult[] = [];
	// One at a time: each folder is checked against the ones created before it.
	for (const folder of folders) results.push(await createOne(folder));
	return results;
}
