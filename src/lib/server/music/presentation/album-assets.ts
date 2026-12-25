/**
 * The file-level half of showing a streamed album properly.
 *
 * A `.strm` shortcut is a text file: it carries a URL and nothing else, so a
 * media server that indexes it has no embedded tags to read. Two of the facts
 * it needs still have a file-level carrier, both verified against Jellyfin
 * 12.4 on the dev box:
 *
 * - the album's art, from `folder.jpg` in the album folder;
 * - the album's artist, from `<artist>` in `album.nfo` - an untagged album is
 *   otherwise attributed to no artist at all and its artist page stays empty.
 *
 * Track titles and numbers have no file carrier: `song.nfo` is ignored, and a
 * filename is taken verbatim as the title. That half is pushed through the
 * media server's own API by `media-server-items.ts`; do not look for it here.
 *
 * Written for streamed albums only. A downloaded album ships embedded tags, and
 * leaving art or an nfo written here beside real files would shadow them.
 */

import { mkdir, readFile, readdir, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { createChildLogger } from '#lib/logging/index.js';
import { getCover } from '../cover-cache.js';
import { sanitizeMusicSegment } from '../paths.js';

const logger = createChildLogger({ module: 'MusicAlbumAssets', logDomain: 'system' });

/** The names Jellyfin's local image provider looks for in a music folder. */
export const ALBUM_ART_FILE = 'folder.jpg';
export const ALBUM_NFO_FILE = 'album.nfo';

export interface AlbumAssetsInput {
	folder: string;
	title: string;
	artist: string;
	year: number | null;
	/** MusicBrainz release-group id (the work) - the better art source. */
	releaseGroupMbid: string | null;
	/** MusicBrainz release id of the chosen edition. */
	releaseMbid: string | null;
}

export interface AlbumAssetsResult {
	art: boolean;
	nfo: boolean;
}

/**
 * `NN Title.strm` - one definition, shared with the item stamper. The stamper
 * has to name the exact file the writer wrote, so a second copy of this format
 * string would silently stop matching every track on a library that already
 * exists.
 */
export function shortcutFileName(
	track: { trackNumber: number | null; title: string },
	index: number
): string {
	const number = String(track.trackNumber ?? index + 1).padStart(2, '0');
	return `${number} ${sanitizeMusicSegment(track.title)}.strm`;
}

/** `Disc N/` on later discs of a multi-disc album, else null. */
export function shortcutDiscFolder(track: { discNumber: number | null }): string | null {
	const disc = track.discNumber ?? 1;
	return disc > 1 ? `Disc ${disc}` : null;
}

function escapeXml(value: string): string {
	return value
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;');
}

async function writeIfChanged(file: string, body: string | Uint8Array): Promise<boolean> {
	try {
		const existing = await readFile(file);
		const next = typeof body === 'string' ? Buffer.from(body, 'utf8') : Buffer.from(body);
		if (existing.equals(next)) return false;
	} catch {
		// Missing file - write it below.
	}
	await writeFile(file, body);
	return true;
}

/**
 * Album art and album artist for a streamed album: `folder.jpg` plus
 * `album.nfo`. Missing art is normal (plenty of releases have no front cover on
 * the Cover Art Archive), so it returns what it managed to write rather than
 * throwing.
 */
export async function writeAlbumAssets(input: AlbumAssetsInput): Promise<AlbumAssetsResult> {
	const result: AlbumAssetsResult = { art: false, nfo: false };

	try {
		await mkdir(input.folder, { recursive: true });
	} catch (error) {
		logger.warn(
			{ folder: input.folder, err: error instanceof Error ? error.message : String(error) },
			'[MusicAlbumAssets] Could not create album folder'
		);
		return result;
	}

	const cover =
		(input.releaseGroupMbid
			? await getCover('release-group', input.releaseGroupMbid, 500)
			: null) ?? (input.releaseMbid ? await getCover('release', input.releaseMbid, 500) : null);

	if (cover) {
		try {
			result.art = await writeIfChanged(join(input.folder, ALBUM_ART_FILE), cover.body);
		} catch (error) {
			logger.warn(
				{ folder: input.folder, err: error instanceof Error ? error.message : String(error) },
				'[MusicAlbumAssets] Could not write album art'
			);
		}
	}

	const lines = [
		'<?xml version="1.0" encoding="utf-8" standalone="yes"?>',
		'<album>',
		`  <title>${escapeXml(input.title)}</title>`,
		`  <artist>${escapeXml(input.artist)}</artist>`
	];
	if (input.year) lines.push(`  <year>${input.year}</year>`);
	if (input.releaseMbid)
		lines.push(`  <musicbrainzalbumid>${input.releaseMbid}</musicbrainzalbumid>`);
	if (input.releaseGroupMbid) {
		lines.push(
			`  <musicbrainzreleasegroupid>${input.releaseGroupMbid}</musicbrainzreleasegroupid>`
		);
	}
	lines.push('</album>', '');

	try {
		result.nfo = await writeIfChanged(join(input.folder, ALBUM_NFO_FILE), lines.join('\n'));
	} catch (error) {
		logger.warn(
			{ folder: input.folder, err: error instanceof Error ? error.message : String(error) },
			'[MusicAlbumAssets] Could not write album nfo'
		);
	}

	return result;
}

/**
 * Which shortcut files an album folder is missing, as relative paths.
 *
 * The writer is not the only thing that touches these folders: a failed write,
 * a deleted file or a tracklist refresh leaves a hole, and a hole stays
 * invisible until a media server shows one fewer track than the album has.
 * Cheap (one directory read per disc) and the only check that can tell a real
 * gap from an album the server has not scanned yet.
 */
export async function missingShortcutFiles(
	folder: string,
	tracks: {
		title: string;
		trackNumber: number | null;
		discNumber: number | null;
		/** The indexed shortcut path; without one the fixed legacy name is expected. */
		shortcutPath?: string;
	}[]
): Promise<string[]> {
	const listings = new Map<string, Set<string> | null>();
	const missing: string[] = [];

	for (const [index, track] of tracks.entries()) {
		const discFolder = shortcutDiscFolder(track);
		const expected = track.shortcutPath ?? join(discFolder ?? '', shortcutFileName(track, index));
		const key = dirname(expected);
		if (!listings.has(key)) {
			try {
				listings.set(key, new Set(await readdir(join(folder, key))));
			} catch {
				// A missing disc folder means every file in it is missing.
				listings.set(key, null);
			}
		}

		if (!listings.get(key)?.has(basename(expected))) missing.push(expected);
	}

	return missing;
}

/**
 * Remove the files this module wrote. Called when a streamed album is replaced
 * by real files: the import's embedded tags must win, and a stale `folder.jpg`
 * would keep overriding them.
 */
export async function removeAlbumAssets(folder: string): Promise<number> {
	let removed = 0;
	for (const name of [ALBUM_ART_FILE, ALBUM_NFO_FILE]) {
		try {
			await unlink(join(folder, name));
			removed += 1;
		} catch {
			// Absent is the normal case.
		}
	}
	return removed;
}
