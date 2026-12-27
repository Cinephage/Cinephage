/**
 * An album import takes every audio file below the folder it is given, so it
 * must never be given a folder that several downloads share.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { access, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { createTestDb, destroyTestDb, clearTestDb } from '../../../test/db-helper.js';
import { asMappedPath } from '../../../test/path-helper';
import {
	albums,
	artists,
	blocklist,
	downloadClients,
	downloadHistory,
	downloadQueue,
	importFailures,
	mediaItems,
	rootFolders
} from '#lib/server/db/schema.js';

const testDb = createTestDb();

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	},
	get sqlite() {
		return testDb.sqlite;
	},
	initializeDatabase: vi.fn().mockResolvedValue(undefined)
}));

const { musicImportService } = await import('./MusicImportService.js');

const QUEUE_ID = 'queue-1';

let baseDir: string;
let library: string;

beforeEach(async () => {
	clearTestDb(testDb);
	for (const table of [blocklist, downloadHistory, importFailures]) testDb.db.delete(table).run();
	baseDir = await mkdtemp(join(tmpdir(), 'cinephage-download-root-'));
	library = join(baseDir, 'library');
	testDb.db
		.insert(downloadClients)
		.values({
			id: 'client-1',
			name: 'Example Client',
			implementation: 'sabnzbd',
			host: 'localhost',
			port: 8080,
			downloadPathLocal: join(baseDir, 'downloads', 'complete'),
			downloadPathRemote: '/remote/complete',
			tempPathLocal: join(baseDir, 'downloads', 'incomplete'),
			tempPathRemote: '/remote/incomplete',
			movieCategory: 'movies',
			tvCategory: 'tv',
			categoryMap: { music: 'music' }
		})
		.run();
	testDb.db
		.insert(rootFolders)
		.values({ id: 'root-1', name: 'Music', path: library, mediaType: 'music' })
		.run();
	testDb.db
		.insert(mediaItems)
		.values({ id: 'item-1', kind: 'album', title: 'Example Album', year: 2020 })
		.run();
	testDb.db.insert(artists).values({ id: 'artist-1', name: 'Example Artist' }).run();
	testDb.db
		.insert(albums)
		.values({
			id: 'album-1',
			mediaItemId: 'item-1',
			artistId: 'artist-1',
			title: 'Example Album',
			year: 2020,
			rootFolderId: 'root-1',
			hasFile: false
		})
		.run();
});

afterEach(() => rm(baseDir, { recursive: true, force: true }));

afterAll(() => destroyTestDb(testDb));

/** A finished album download whose row names `path`, with one audio file somewhere below it. */
async function insertDownload(
	path: string,
	row: Partial<typeof downloadQueue.$inferInsert> = { outputPath: path }
) {
	await mkdir(join(path, 'Example.Release'), { recursive: true });
	await writeFile(join(path, 'Example.Release', '01 - One.flac'), Buffer.alloc(100 * 1024, 1));
	testDb.db
		.insert(downloadQueue)
		.values({
			id: QUEUE_ID,
			downloadClientId: 'client-1',
			downloadId: 'remote-1',
			title: 'Example.Release',
			protocol: 'usenet',
			status: 'completed',
			mediaItemId: 'item-1',
			...row
		})
		.run();
}

const readRow = () =>
	testDb.db.select().from(downloadQueue).where(eq(downloadQueue.id, QUEUE_ID)).get()!;

/** Refused like any failed album import, but the release itself is not to blame. */
async function expectRefused(path: string, importing: Promise<unknown>) {
	const reason = `Cannot import from ${path}: it is not a folder of this download but one that several downloads share`;
	await expect(importing).rejects.toThrow(reason);
	await expect(access(library)).rejects.toThrow();
	expect(readRow()).toMatchObject({ status: 'failed', errorMessage: reason, importFailed: true });
	expect(testDb.db.select().from(importFailures).all()).toMatchObject([
		{ releaseTitle: 'Example.Release', status: 'failed', reasonDetail: reason }
	]);
	expect(testDb.db.select().from(blocklist).all()).toEqual([]);
}

describe('MusicImportService - folders several downloads share', () => {
	it.each([
		{ folder: 'the download root', path: 'downloads/complete' },
		{ folder: 'the download root with a trailing slash', path: 'downloads/complete/' },
		{ folder: 'the movie category', path: 'downloads/complete/movies' },
		{ folder: 'the TV category', path: 'downloads/complete/tv' },
		{ folder: 'the music category', path: 'downloads/complete/music' },
		{ folder: 'the temp root', path: 'downloads/incomplete' },
		{ folder: 'the music category of the temp root', path: 'downloads/incomplete/music' },
		{ folder: 'a folder above the roots', path: 'downloads' }
	])('refuses to import an album from $folder', async ({ path }) => {
		const source = `${baseDir}/${path}`;
		await insertDownload(source);

		await expectRefused(source, musicImportService.importFromQueue(QUEUE_ID));
	});

	it('refuses a client path that maps to a shared folder', async () => {
		const source = join(baseDir, 'downloads', 'complete', 'music');
		await insertDownload(source, { clientDownloadPath: '/remote/complete/music' });

		await expectRefused(asMappedPath(source), musicImportService.importFromQueue(QUEUE_ID));
	});

	it('refuses a shared folder when a person asks for the import', async () => {
		const source = join(baseDir, 'downloads', 'complete', 'music');
		await insertDownload(source);

		await expectRefused(source, musicImportService.importFromQueueForAlbum('album-1'));
	});

	it.each([
		{ where: 'below a category', path: 'downloads/complete/music/Example.Job' },
		{ where: 'directly below the download root', path: 'downloads/complete/Example.Job' }
	])('imports the folder of one download $where', async ({ path }) => {
		await insertDownload(join(baseDir, path));

		await expect(musicImportService.importFromQueue(QUEUE_ID)).resolves.toMatchObject({
			status: 'imported',
			filesImported: 1
		});
		expect(readRow().status).toBe('imported');
		expect(await readdir(join(library, 'Example Artist', 'Example Album (2020)'))).toEqual([
			'01 - One.flac'
		]);
	});

	it('imports what a client without a local path names', async () => {
		testDb.db.update(downloadClients).set({ downloadPathLocal: null, tempPathLocal: null }).run();
		await insertDownload(join(baseDir, 'downloads', 'complete', 'music'));

		await expect(musicImportService.importFromQueue(QUEUE_ID)).resolves.toMatchObject({
			status: 'imported',
			filesImported: 1
		});
	});
});
