/**
 * The download monitor's poll and an album import of the same queue row. The
 * poll, the importer, the database and the files are real; only the download
 * client is faked, and one file copy is held back.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTestDb, clearTestDb, destroyTestDb } from '../../../test/db-helper';
import {
	albums,
	artists,
	downloadClients,
	downloadQueue,
	mediaItems,
	movies,
	rootFolders
} from '#lib/server/db/schema.js';
import type { DownloadClient } from '#lib/types/downloadClient.js';
import type { DownloadInfo, IDownloadClient } from '#lib/server/downloadClients/core/interfaces.js';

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

/** What the client answers when the poll asks for its downloads. */
const getDownloads = vi.fn<() => Promise<DownloadInfo[]>>();
const { downloadMonitor } = await import('#lib/server/downloadClients/monitoring/index.js');
const { musicImportService } = await import('./MusicImportService.js');

// The poll of one client, with the rows as they are when it starts
const poll = () => {
	const client = testDb.db.select().from(downloadClients).get() as unknown as DownloadClient;
	const instance = { getDownloads, getDownload: async () => null } as unknown as IDownloadClient;
	// @ts-expect-error - private
	return downloadMonitor.pollClient(client, instance, [row()]) as Promise<number>;
};
const row = () => testDb.db.select().from(downloadQueue).get()!;

let baseDir: string;
const removed: string[] = [];
downloadMonitor.on('queue:removed', (id) => removed.push(id));

/** An album download that finished an hour ago and that the client no longer lists. */
beforeEach(async () => {
	clearTestDb(testDb);
	removed.length = 0;
	getDownloads.mockReset().mockResolvedValue([]);

	baseDir = await mkdtemp(join(tmpdir(), 'music-poll-'));
	const job = join(baseDir, 'complete', 'music', 'Example.Release');
	await mkdir(job, { recursive: true });
	await writeFile(join(job, '01 - One.flac'), Buffer.alloc(100 * 1024, 1));
	testDb.db
		.insert(downloadClients)
		.values({
			id: 'client-1',
			name: 'sab',
			implementation: 'sabnzbd',
			host: 'localhost',
			port: 1,
			downloadPathLocal: join(baseDir, 'complete'),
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
			rootFolderId: 'root-1'
		})
		.run();
	const hourAgo = new Date(Date.now() - 3_600_000).toISOString();
	testDb.db
		.insert(downloadQueue)
		.values({
			id: 'queue-1',
			downloadClientId: 'client-1',
			downloadId: 'job-1',
			title: 'Example.Release',
			protocol: 'usenet',
			status: 'completed',
			outputPath: job,
			addedAt: hourAgo,
			completedAt: hourAgo,
			mediaItemId: 'item-1'
		})
		.run();
});

/** Lets a held copy go, so a failed test cannot leave the import running. */
let releaseHeld = async (): Promise<unknown> => undefined;

afterEach(async () => {
	await releaseHeld();
	vi.restoreAllMocks();
	await rm(baseDir, { recursive: true, force: true });
});
afterAll(() => destroyTestDb(testDb));

/** Starts the import and holds it at the file copy until `finish` is called. */
async function startHeldImport({ fail = false } = {}) {
	let release = () => {};
	const held = new Promise<void>((resolve) => (release = resolve));
	const service = musicImportService as unknown as {
		placeFile: (...args: unknown[]) => Promise<boolean>;
	};
	const original = service.placeFile.bind(service);
	const copying = vi.spyOn(service, 'placeFile').mockImplementation(async (...args) => {
		await held;
		if (fail) throw new Error('disk full');
		return original(...args);
	});
	const done = musicImportService.importFromQueue('queue-1').then(
		() => 'imported',
		() => 'failed'
	);
	await vi.waitFor(() => expect(copying).toHaveBeenCalled(), { timeout: 10_000 });
	const finish = () => {
		release();
		return done;
	};
	releaseHeld = finish;
	return { finish };
}

describe('poll during an album import', () => {
	it('leaves the row in the queue', async () => {
		const running = await startHeldImport();

		await poll();

		expect(row().status).toBe('completed');
		expect(removed).toEqual([]);
		expect(await running.finish()).toBe('imported');
		expect(row().status).toBe('imported');
	});

	it('lets a failing import end as failed', async () => {
		const running = await startHeldImport({ fail: true });

		await poll();

		expect(row().status).toBe('completed');
		expect(await running.finish()).toBe('failed');
		await poll();
		expect(row()).toMatchObject({ status: 'failed', errorMessage: 'disk full' });
		expect(removed).toEqual([]);
	});

	// The poll has read the rows before it asks the client for its downloads
	it('keeps the result of an import that ends while the client answers', async () => {
		const running = await startHeldImport();
		getDownloads.mockImplementation(async () => {
			await running.finish();
			return [];
		});

		await poll();

		expect(row().status).toBe('imported');
		expect(removed).toEqual([]);
	});

	it('keeps the failure of an import that ends while the client answers', async () => {
		const running = await startHeldImport({ fail: true });
		getDownloads.mockImplementation(async () => {
			await running.finish();
			return [];
		});

		await poll();

		expect(row()).toMatchObject({ status: 'failed', errorMessage: 'disk full' });
		expect(removed).toEqual([]);
	});

	it('leaves a seeding album row in the queue while it is imported', async () => {
		testDb.db.update(downloadQueue).set({ protocol: 'torrent', status: 'seeding' }).run();
		const running = await startHeldImport();

		await poll();

		expect(row().status).toBe('seeding');
		expect(removed).toEqual([]);
		expect(await running.finish()).toBe('imported');
	});

	it('still removes a seeding movie row, without asking the music importer', async () => {
		testDb.db
			.insert(movies)
			.values({ id: 'movie-1', tmdbId: 1, title: 'Example Movie', path: 'Example' })
			.run();
		testDb.db
			.update(downloadQueue)
			.set({ protocol: 'torrent', status: 'seeding', mediaItemId: null, movieId: 'movie-1' })
			.run();
		const asked = vi.spyOn(musicImportService, 'isImporting');

		await poll();

		expect(row().status).toBe('removed');
		expect(removed).toEqual(['queue-1']);
		expect(asked).not.toHaveBeenCalled();
	});

	it('still removes a finished album row that nothing is importing', async () => {
		await poll();

		expect(row().status).toBe('removed');
		expect(removed).toEqual(['queue-1']);
	});
});
