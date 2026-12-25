import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { createTestDb, destroyTestDb } from '../../../test/db-helper.js';

const testDb = createTestDb();

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	},
	get sqlite() {
		return testDb.sqlite;
	},
	initializeDatabase: vi.fn()
}));
vi.mock('#lib/server/library/LibraryEntityService.js', () => ({
	getLibraryEntityService: () => ({
		resolveOwningLibraryForRootFolder: vi.fn(async () => ({ id: 'lib-b' }))
	})
}));
vi.mock('#lib/server/notifications/mediabrowser/index.js', () => ({
	getMediaBrowserNotifier: () => ({ queueUpdate: vi.fn() })
}));

const { albums, artists, libraries, mediaItems, rootFolders, trackFiles } =
	await import('#lib/server/db/schema.js');
const { describeMusicLocation, moveMusicFolders, updateMusicLocation } =
	await import('./music-relocate.js');

let base: string;
let rootA: string;
let rootB: string;

async function addAlbum(id: string, artistId: string, folder: string) {
	await mkdir(join(rootA, folder), { recursive: true });
	await writeFile(join(rootA, folder, '01.flac'), 'x');
	testDb.db.insert(mediaItems).values({ id, kind: 'album', title: id }).run();
	testDb.db
		.insert(albums)
		.values({
			id,
			mediaItemId: id,
			artistId,
			title: id,
			path: join(rootA, folder),
			rootFolderId: 'a',
			hasFile: true
		})
		.run();
	testDb.db.insert(trackFiles).values({ albumId: id, relativePath: '01.flac' }).run();
}

const album = (id: string) => testDb.db.select().from(albums).where(eq(albums.id, id)).get()!;

beforeEach(async () => {
	for (const table of [trackFiles, albums, mediaItems, artists, rootFolders]) {
		testDb.db.delete(table).run();
	}
	testDb.db.delete(libraries).where(eq(libraries.id, 'lib-b')).run();
	if (base) await rm(base, { recursive: true, force: true });
	base = await mkdtemp(join(tmpdir(), 'music-relocate-'));
	rootA = join(base, 'a');
	rootB = join(base, 'b');
	await mkdir(rootB, { recursive: true });
	testDb.db
		.insert(libraries)
		.values({ id: 'lib-b', name: 'B', slug: 'relocate-b', mediaType: 'music' })
		.run();
	testDb.db
		.insert(rootFolders)
		.values([
			{ id: 'a', name: 'A', path: rootA, mediaType: 'music' },
			{ id: 'b', name: 'B', path: rootB, mediaType: 'music' }
		])
		.run();
	testDb.db.insert(artists).values({ id: 'artist', name: 'Artist', rootFolderId: 'a' }).run();
	await addAlbum('one', 'artist', 'Artist/One');
	await addAlbum('two', 'artist', 'Artist/Two');
});

afterAll(async () => {
	destroyTestDb(testDb);
	await rm(base, { recursive: true, force: true });
});

describe('music location changes', () => {
	it('refuses a root change that would leave files behind', async () => {
		await expect(updateMusicLocation('album', 'one', { rootFolderId: 'b' })).rejects.toThrow(
			/already has files/
		);
	});

	it('moves one album and leaves its sibling', async () => {
		const request = await updateMusicLocation('album', 'one', {
			rootFolderId: 'b',
			moveFilesOnRootChange: true
		});
		await moveMusicFolders(request!);

		expect(album('one')).toMatchObject({ path: join(rootB, 'Artist/One'), rootFolderId: 'b' });
		expect(existsSync(join(rootB, 'Artist/One/01.flac'))).toBe(true);
		expect(existsSync(join(rootA, 'Artist/Two/01.flac'))).toBe(true);
	});

	it('moves the whole artist folder with its artwork', async () => {
		await writeFile(join(rootA, 'Artist/artist.jpg'), 'x');
		const request = await updateMusicLocation('artist', 'artist', {
			rootFolderId: 'b',
			moveFilesOnRootChange: true
		});
		await moveMusicFolders(request!);

		expect(existsSync(join(rootB, 'Artist/artist.jpg'))).toBe(true);
		expect(existsSync(join(rootA, 'Artist'))).toBe(false);
		expect(album('two').path).toBe(join(rootB, 'Artist/Two'));
		expect(describeMusicLocation('artist', 'artist')).toMatchObject({
			rootFolderId: 'b',
			folderName: 'Artist'
		});
	});

	it('refuses to move a folder that holds another artist', async () => {
		testDb.db.insert(artists).values({ id: 'other', name: 'Other', rootFolderId: 'a' }).run();
		await addAlbum('guest', 'other', 'Artist/One/Guest');

		await expect(
			updateMusicLocation('album', 'one', { rootFolderId: 'b', moveFilesOnRootChange: true })
		).rejects.toThrow(/another album/);
	});

	it('refuses to move onto an existing folder', async () => {
		await mkdir(join(rootB, 'Artist/One'), { recursive: true });

		await expect(
			updateMusicLocation('album', 'one', { rootFolderId: 'b', moveFilesOnRootChange: true })
		).rejects.toThrow(/already exists/);
	});

	it('repoints an artist folder renamed on disk without moving anything', async () => {
		await rename(join(rootA, 'Artist'), join(rootA, 'Renamed'));
		await updateMusicLocation('artist', 'artist', { folderPath: 'Renamed' });

		expect(album('one').path).toBe(join(rootA, 'Renamed/One'));
		expect(album('two')).toMatchObject({ path: join(rootA, 'Renamed/Two'), hasFile: true });
	});

	it('rejects a folder that is missing or outside the root', async () => {
		await expect(updateMusicLocation('album', 'one', { folderPath: 'Nope' })).rejects.toThrow(
			/does not exist/
		);
		await expect(updateMusicLocation('album', 'one', { folderPath: '../b' })).rejects.toThrow(
			/within the root/
		);
	});
});
