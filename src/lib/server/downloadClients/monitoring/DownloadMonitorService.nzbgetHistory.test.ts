/**
 * What the poll does with a download that NZBGet lists as finished. The real
 * pollClient, NZBGet client and music importer run on an in-memory database and
 * real folders; only NZBGet's HTTP answers are stubbed.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { clearTestDb, createTestDb, destroyTestDb } from '../../../../test/db-helper';
import { asMappedPath } from '../../../../test/path-helper';
import { nzbgetGroup, nzbgetHistoryItem, stubNzbget } from '../../../../test/fixtures/nzbget';
import {
	albums,
	artists,
	blocklist,
	downloadClients,
	downloadHistory,
	downloadQueue,
	mediaItems,
	movies,
	rootFolders
} from '#lib/server/db/schema.js';
import type { DownloadClient } from '#lib/types/downloadClient.js';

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

vi.mock('#lib/server/tmdb.js', () => ({
	tmdb: {
		searchMovies: vi.fn().mockResolvedValue({ results: [] }),
		searchTv: vi.fn().mockResolvedValue({ results: [] })
	}
}));

const { getDownloadMonitor } = await import('./DownloadMonitorService');
const { importService } = await import('../import');
const { NZBGetClient } = await import('../nzbget');
const { getDownloadClientManager } = await import('../DownloadClientManager');
const { musicImportService } = await import('#lib/server/music/MusicImportService.js');

const instance = new NZBGetClient({ host: 'localhost', port: 6789, useSsl: false });

let baseDir: string;
let job: string;

beforeEach(async () => {
	clearTestDb(testDb);
	testDb.db.delete(blocklist).run();
	testDb.db.delete(downloadHistory).run();
	baseDir = await mkdtemp(join(tmpdir(), 'cinephage-nzbget-'));
	job = join(baseDir, 'complete', 'music', 'Example.Release');
	await mkdir(job, { recursive: true });
	await writeFile(join(job, '01 - One.flac'), Buffer.alloc(100 * 1024, 1));

	testDb.db
		.insert(downloadClients)
		.values({
			id: 'client-1',
			name: 'NZBGet',
			implementation: 'nzbget',
			host: 'localhost',
			port: 6789,
			downloadPathLocal: join(baseDir, 'complete'),
			movieCategory: 'movies',
			tvCategory: 'tv',
			categoryMap: { music: 'music' }
		})
		.run();
	testDb.db
		.insert(rootFolders)
		.values({ id: 'root-1', name: 'Music', path: join(baseDir, 'library'), mediaType: 'music' })
		.run();
	testDb.db.insert(mediaItems).values({ id: 'item-1', kind: 'album', title: 'Example' }).run();
	testDb.db.insert(artists).values({ id: 'artist-1', name: 'Example Artist' }).run();
	testDb.db
		.insert(albums)
		.values({
			id: 'album-1',
			mediaItemId: 'item-1',
			artistId: 'artist-1',
			title: 'Example Album',
			year: 2020,
			rootFolderId: 'root-1'
		})
		.run();
	testDb.db.insert(movies).values({ id: 'movie-1', tmdbId: 1, title: 'Example', path: 'x' }).run();
});

afterEach(async () => {
	// The row says imported a little before the import has ended, and the next
	// test uses the same id: its import would be refused as already running.
	await vi.waitFor(() => expect(musicImportService.isImporting('queue-1')).toBe(false), {
		timeout: 10_000
	});
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	await rm(baseDir, { recursive: true, force: true });
});

afterAll(() => destroyTestDb(testDb));

function readRow() {
	return testDb.db.select().from(downloadQueue).where(eq(downloadQueue.id, 'queue-1')).get()!;
}

function addRow(values: Partial<typeof downloadQueue.$inferInsert>) {
	testDb.db
		.insert(downloadQueue)
		.values({
			id: 'queue-1',
			downloadClientId: 'client-1',
			downloadId: '7',
			title: 'Example.Release',
			protocol: 'usenet',
			status: 'downloading',
			addedAt: new Date().toISOString(),
			...values
		})
		.run();
}

async function poll() {
	const client = testDb.db.select().from(downloadClients).get() as unknown as DownloadClient;
	// @ts-expect-error - exercising the private poll directly
	await getDownloadMonitor().pollClient(client, instance, [readRow()]);
}

const albumAnswer = (Status: string) => ({
	history: [nzbgetHistoryItem({ Status, Category: 'music', DestDir: job })]
});

describe('pollClient with a finished NZBGet download', () => {
	it.each(['SUCCESS/ALL', 'SUCCESS/UNPACK'])('imports an album reported as %s', async (Status) => {
		stubNzbget(albumAnswer(Status));
		addRow({ mediaItemId: 'item-1' });

		await poll();

		await vi.waitFor(() => expect(readRow().status).toBe('imported'), { timeout: 10_000 });
		expect(await readdir(join(baseDir, 'library', 'Example Artist'))).toHaveLength(1);
		expect(testDb.db.select().from(blocklist).all()).toEqual([]);
	});

	it('hands a finished movie to the video importer', async () => {
		const requestImport = vi
			.spyOn(importService, 'requestImport')
			.mockResolvedValue({ status: 'queued' });
		stubNzbget({ history: [nzbgetHistoryItem({ DestDir: job })] });
		addRow({ movieId: 'movie-1' });

		await poll();

		expect(requestImport.mock.calls).toEqual([['queue-1']]);
		expect(readRow()).toMatchObject({ status: 'completed', outputPath: asMappedPath(job) });
		expect(testDb.db.select().from(blocklist).all()).toEqual([]);
	});

	// A row that was wrongly failed is still polled, and NZBGet still lists it.
	it('takes up a row again that had been failed for a successful download', async () => {
		stubNzbget(albumAnswer('SUCCESS/UNPACK'));
		addRow({ mediaItemId: 'item-1', status: 'failed' });

		await poll();
		expect(readRow().status).toBe('completed');
		await poll();

		await vi.waitFor(() => expect(readRow().status).toBe('imported'), { timeout: 10_000 });
	});

	it('still fails and blocklists a failed download', async () => {
		stubNzbget(albumAnswer('FAILURE/UNPACK'));
		addRow({ mediaItemId: 'item-1' });

		await poll();

		expect(readRow().status).toBe('failed');
		expect(testDb.db.select().from(blocklist).all()).toHaveLength(1);
	});

	it('leaves a download in post-processing alone', async () => {
		stubNzbget({ listgroups: [nzbgetGroup({ NZBID: 7, Status: 'UNPACKING', Category: 'music' })] });
		addRow({ mediaItemId: 'item-1' });

		await poll();

		expect(readRow().status).toBe('downloading');
		expect(testDb.db.select().from(blocklist).all()).toEqual([]);
	});
});

describe('cleanupOrphanedDownloads with NZBGet history', () => {
	// The clean-up does not look at the remove-after-import setting.
	it('removes a finished entry that no queue row tracks', async () => {
		const calls = stubNzbget({
			history: [nzbgetHistoryItem({ NZBID: 99, ID: 99, Category: 'tv' })],
			editqueue: true
		});
		testDb.db.update(downloadClients).set({ removeAfterImport: false }).run();
		const client = testDb.db.select().from(downloadClients).get() as unknown as DownloadClient;
		vi.spyOn(getDownloadClientManager(), 'getEnabledClients').mockResolvedValue([
			{ client, instance }
		]);

		await getDownloadMonitor().cleanupOrphanedDownloads();

		expect(calls.filter((call) => call.method === 'editqueue')).toEqual([
			{ method: 'editqueue', params: ['HistoryDelete', 0, '', [99]] }
		]);
	});
});

describe('listUnmatchedDownloads with NZBGet history', () => {
	it('lists a finished download with the time NZBGet gives', async () => {
		const movieJob = join(baseDir, 'complete', 'movies', 'Example.Movie');
		await mkdir(movieJob, { recursive: true });
		await writeFile(join(movieJob, 'Example.Movie.mkv'), Buffer.alloc(100 * 1024, 1));
		stubNzbget({ history: [nzbgetHistoryItem({ DestDir: movieJob })] });
		const client = testDb.db.select().from(downloadClients).get() as unknown as DownloadClient;
		vi.spyOn(getDownloadClientManager(), 'getEnabledClients').mockResolvedValue([
			{ client, instance }
		]);

		const { items } = await getDownloadMonitor().listUnmatchedDownloads();

		expect(items).toMatchObject([{ status: 'completed', date: '2023-11-14T22:13:20.000Z' }]);
	});
});
