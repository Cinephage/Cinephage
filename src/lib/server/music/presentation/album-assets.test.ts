/**
 * The file-level carriers for a streamed album.
 *
 * A shortcut is a text file, so the only things a media server can learn from
 * the folder are the two this module writes: `folder.jpg` (album art) and
 * `album.nfo` (the album artist, which an untagged album otherwise has none of).
 * The rest of the naming has to stay byte-identical to what the shortcut writer
 * used, or the item stamper stops finding its own tracks.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const covers = vi.hoisted(() => ({ getCover: vi.fn() }));

vi.mock('../cover-cache.js', () => covers);

import {
	ALBUM_ART_FILE,
	ALBUM_NFO_FILE,
	missingShortcutFiles,
	removeAlbumAssets,
	shortcutDiscFolder,
	shortcutFileName,
	writeAlbumAssets
} from './album-assets.js';

const ART_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);

let folder: string;

beforeEach(async () => {
	folder = await mkdtemp(join(tmpdir(), 'music-assets-'));
	covers.getCover.mockReset();
	covers.getCover.mockResolvedValue({ body: ART_BYTES, contentType: 'image/jpeg' });
});

afterEach(async () => {
	await rm(folder, { recursive: true, force: true });
});

describe('shortcutFileName', () => {
	it('pads the track number and keeps the title', () => {
		expect(shortcutFileName({ trackNumber: 4, title: 'Finally Moving' }, 3)).toBe(
			'04 Finally Moving.strm'
		);
	});

	it('falls back to the position when the release has no track numbers', () => {
		expect(shortcutFileName({ trackNumber: null, title: 'Intro' }, 0)).toBe('01 Intro.strm');
	});

	it('uses the same sanitiser the folder names use', () => {
		expect(shortcutFileName({ trackNumber: 1, title: 'A/B: C?' }, 0)).toBe('01 A-B: C?.strm');
	});
});

describe('shortcutDiscFolder', () => {
	it('nests later discs only', () => {
		expect(shortcutDiscFolder({ discNumber: 1 })).toBeNull();
		expect(shortcutDiscFolder({ discNumber: 3 })).toBe('Disc 3');
		expect(shortcutDiscFolder({ discNumber: null })).toBeNull();
	});
});

describe('writeAlbumAssets', () => {
	it('writes album art and an album nfo naming the artist', async () => {
		const result = await writeAlbumAssets({
			folder,
			title: 'Discovery',
			artist: 'Daft Punk',
			year: 2001,
			releaseGroupMbid: 'rg-1',
			releaseMbid: 'rel-1'
		});

		expect(result).toEqual({ art: true, nfo: true });
		expect(covers.getCover).toHaveBeenCalledWith('release-group', 'rg-1', 500);
		expect(new Uint8Array(await readFile(join(folder, ALBUM_ART_FILE)))).toEqual(ART_BYTES);

		const nfo = await readFile(join(folder, ALBUM_NFO_FILE), 'utf8');
		expect(nfo).toContain('<artist>Daft Punk</artist>');
		expect(nfo).toContain('<title>Discovery</title>');
		expect(nfo).toContain('<year>2001</year>');
		expect(nfo).toContain('<musicbrainzalbumid>rel-1</musicbrainzalbumid>');
	});

	it('falls back to the edition cover when the release group has none', async () => {
		covers.getCover.mockResolvedValueOnce(null).mockResolvedValueOnce({
			body: ART_BYTES,
			contentType: 'image/jpeg'
		});

		const result = await writeAlbumAssets({
			folder,
			title: 'Discovery',
			artist: 'Daft Punk',
			year: 2001,
			releaseGroupMbid: 'rg-1',
			releaseMbid: 'rel-1'
		});

		expect(covers.getCover).toHaveBeenNthCalledWith(2, 'release', 'rel-1', 500);
		expect(result.art).toBe(true);
	});

	it('still writes the nfo when no art exists anywhere', async () => {
		covers.getCover.mockResolvedValue(null);

		const result = await writeAlbumAssets({
			folder,
			title: 'Unknown Album',
			artist: 'Nobody',
			year: null,
			releaseGroupMbid: null,
			releaseMbid: null
		});

		expect(result).toEqual({ art: false, nfo: true });
		expect(covers.getCover).not.toHaveBeenCalled();
	});

	it('escapes xml metacharacters in the artist', async () => {
		await writeAlbumAssets({
			folder,
			title: 'Live & Loud',
			artist: 'Simon & Garfunkel <live>',
			year: 1969,
			releaseGroupMbid: null,
			releaseMbid: null
		});

		const nfo = await readFile(join(folder, ALBUM_NFO_FILE), 'utf8');
		expect(nfo).toContain('<artist>Simon &amp; Garfunkel &lt;live&gt;</artist>');
	});

	it('does not rewrite files that are already correct', async () => {
		const input = {
			folder,
			title: 'Discovery',
			artist: 'Daft Punk',
			year: 2001,
			releaseGroupMbid: 'rg-1',
			releaseMbid: 'rel-1'
		};
		await writeAlbumAssets(input);

		expect(await writeAlbumAssets(input)).toEqual({ art: false, nfo: false });
	});

	it('leaves an unrelated file in the folder alone', async () => {
		await writeFile(join(folder, 'notes.txt'), 'keep me');
		await writeAlbumAssets({
			folder,
			title: 'Discovery',
			artist: 'Daft Punk',
			year: 2001,
			releaseGroupMbid: null,
			releaseMbid: null
		});
		await removeAlbumAssets(folder);

		expect(await readFile(join(folder, 'notes.txt'), 'utf8')).toBe('keep me');
	});
});

describe('removeAlbumAssets', () => {
	it('removes both files it wrote and reports how many', async () => {
		await writeAlbumAssets({
			folder,
			title: 'Discovery',
			artist: 'Daft Punk',
			year: 2001,
			releaseGroupMbid: 'rg-1',
			releaseMbid: null
		});

		expect(await removeAlbumAssets(folder)).toBe(2);
		expect(await removeAlbumAssets(folder)).toBe(0);
	});
});

describe('missingShortcutFiles', () => {
	it('names the files a folder no longer has', async () => {
		await writeFile(join(folder, '01 Intro.strm'), 'url');
		await writeFile(join(folder, '03 Last.strm'), 'url');

		const missing = await missingShortcutFiles(folder, [
			{ title: 'Intro', trackNumber: 1, discNumber: 1 },
			{ title: 'Gone', trackNumber: 2, discNumber: 1 },
			{ title: 'Last', trackNumber: 3, discNumber: 1 }
		]);

		expect(missing).toEqual(['02 Gone.strm']);
	});

	it('reports every file of a disc folder that is missing entirely', async () => {
		const missing = await missingShortcutFiles(folder, [
			{ title: 'One', trackNumber: 1, discNumber: 2 }
		]);

		expect(missing).toEqual([join('Disc 2', '01 One.strm')]);
	});

	it('is empty for a complete folder', async () => {
		await writeFile(join(folder, '01 Intro.strm'), 'url');

		expect(
			await missingShortcutFiles(folder, [{ title: 'Intro', trackNumber: 1, discNumber: 1 }])
		).toEqual([]);
	});
});
