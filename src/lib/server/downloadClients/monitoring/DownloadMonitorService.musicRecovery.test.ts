/**
 * Which importer the poll hands a finished download to, on every path that
 * hands one over. The real pollClient and the real music importer run on an
 * in-memory database and real folders; only the download client is a stand-in.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { access, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { createTestDb, destroyTestDb, clearTestDb } from '../../../../test/db-helper';
import {
	albums,
	artists,
	downloadClients,
	downloadHistory,
	downloadQueue,
	importFailures,
	mediaItems,
	movies,
	rootFolders
} from '#lib/server/db/schema.js';
import type { DownloadClient } from '#lib/types/downloadClient.js';
import type { DownloadInfo, IDownloadClient } from '../core/interfaces';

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

const { getDownloadMonitor } = await import('./DownloadMonitorService');
const { importService } = await import('../import');
const { musicImportService } = await import('#lib/server/music/MusicImportService.js');

type QueueInsert = typeof downloadQueue.$inferInsert;

const CLIENT_ID = 'client-1';
const HOUR_AGO = new Date(Date.now() - 60 * 60_000).toISOString();
// The import these tests wait for copies real files; under a loaded test run it can take
// longer than the one second vi.waitFor allows by default.
const WAIT = { timeout: 10_000 };

/** Every place in the poll that hands a finished download to an importer. */
const PLACES: Array<{ place: string; row: Partial<QueueInsert>; inClient?: boolean }> = [
	{
		place: 'a download the client reports as finished',
		row: { protocol: 'usenet', status: 'downloading' },
		inClient: true
	},
	{
		place: 'a usenet download gone from the client whose output path exists',
		row: { protocol: 'usenet', status: 'downloading', progress: '0.9' }
	},
	{
		place: 'a torrent seen at 100 % and then gone from the client',
		row: { protocol: 'torrent', status: 'downloading', progress: '1' }
	},
	{
		place: 'an awaiting torrent whose files are there again',
		row: {
			protocol: 'torrent',
			status: 'awaiting',
			progress: '1',
			importAttempts: 1,
			lastAttemptAt: HOUR_AGO
		}
	}
];

let baseDir: string;
let library: string;

beforeEach(async () => {
	clearTestDb(testDb);
	testDb.db.delete(downloadHistory).run();
	testDb.db.delete(importFailures).run();
	baseDir = await mkdtemp(join(tmpdir(), 'cinephage-music-recovery-'));
	library = join(baseDir, 'library');
	testDb.db
		.insert(downloadClients)
		.values({
			id: CLIENT_ID,
			name: 'Client',
			implementation: 'sabnzbd',
			host: 'localhost',
			port: 8080,
			downloadPathLocal: join(baseDir, 'complete'),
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
	testDb.db.insert(movies).values({ id: 'movie-1', tmdbId: 1, title: 'Example', path: 'x' }).run();
});

afterEach(async () => {
	vi.restoreAllMocks();
	await rm(baseDir, { recursive: true, force: true });
});

afterAll(() => destroyTestDb(testDb));

/** A finished download on disk, its queue row, and one poll of the client. */
async function pollFinishedDownload(
	{ row, inClient }: (typeof PLACES)[number],
	target: Partial<QueueInsert>,
	fileName: string
): Promise<string> {
	const id = randomUUID();
	const outputPath = join(baseDir, 'complete', 'music', 'Example.Release');
	await mkdir(outputPath, { recursive: true });
	// Large enough to count as audio, small enough not to be judged sparse.
	await writeFile(join(outputPath, fileName), Buffer.alloc(100 * 1024, 1));
	testDb.db
		.insert(downloadQueue)
		.values({
			id,
			downloadClientId: CLIENT_ID,
			downloadId: `remote-${id}`,
			title: 'Example.Release',
			outputPath,
			// Past every grace period for a missing download.
			addedAt: HOUR_AGO,
			...row,
			...target
		})
		.run();

	const finished: DownloadInfo = {
		id: `remote-${id}`,
		hash: `remote-${id}`,
		name: 'Example.Release',
		progress: 1,
		status: 'completed',
		size: 100 * 1024,
		downloadSpeed: 0,
		uploadSpeed: 0,
		savePath: outputPath,
		contentPath: outputPath,
		canMoveFiles: true,
		canBeRemoved: true
	};
	const client = {
		...testDb.db.select().from(downloadClients).get(),
		implementation: row.protocol === 'usenet' ? 'sabnzbd' : 'qbittorrent'
	} as unknown as DownloadClient;
	const instance = {
		getDownloads: async () => (inClient ? [finished] : []),
		getDownload: async () => null
	} as unknown as IDownloadClient;

	// @ts-expect-error - exercising the private poll directly
	await getDownloadMonitor().pollClient(client, instance, [readRow(id)]);
	return id;
}

function readRow(id: string) {
	return testDb.db.select().from(downloadQueue).where(eq(downloadQueue.id, id)).get()!;
}

describe('pollClient - the importer a finished download goes to', () => {
	it.each(PLACES)('imports an album: $place', async (scenario) => {
		const id = await pollFinishedDownload(scenario, { mediaItemId: 'item-1' }, '01 - One.flac');

		await vi.waitFor(() => expect(readRow(id).status).toBe('imported'), WAIT);
		expect(readRow(id).errorMessage).toBeNull();
		expect(await readdir(join(library, 'Example Artist', 'Example Album (2020)'))).toEqual([
			'01 - One.flac'
		]);
	});

	it.each(PLACES)('fails the row when the album import fails: $place', async (scenario) => {
		const unhandled = vi.fn();
		process.on('unhandledRejection', unhandled);
		try {
			const id = await pollFinishedDownload(scenario, { mediaItemId: 'item-1' }, 'readme.txt');

			await vi.waitFor(() => expect(readRow(id).status).toBe('failed'), WAIT);
			expect(readRow(id)).toMatchObject({
				errorMessage: expect.stringContaining('No audio files found'),
				importFailed: true
			});
			expect(testDb.db.select().from(importFailures).all()).toMatchObject([
				{
					releaseTitle: 'Example.Release',
					status: 'failed',
					reasonDetail: expect.stringContaining('No audio files found')
				}
			]);
			await new Promise((resolve) => setTimeout(resolve, 20));
			expect(unhandled).not.toHaveBeenCalled();
		} finally {
			process.off('unhandledRejection', unhandled);
		}
	});

	it('does not import an album from the folder of its whole category', async () => {
		const [, usenetGone] = PLACES;
		const category = join(baseDir, 'complete', 'music');

		const id = await pollFinishedDownload(
			usenetGone,
			{ mediaItemId: 'item-1', outputPath: category },
			'01 - Other album.flac'
		);

		await vi.waitFor(() => expect(readRow(id).status).toBe('failed'), WAIT);
		expect(readRow(id).errorMessage).toContain(`Cannot import from ${category}`);
		await expect(access(library)).rejects.toThrow();
	});

	it.each(PLACES)('does not wait for the album import: $place', async (scenario) => {
		let finishImport = () => {};
		const importFromQueue = vi.spyOn(musicImportService, 'importFromQueue').mockReturnValue(
			new Promise((_, reject) => {
				finishImport = () => reject(new Error('stopped by the test'));
			})
		);

		// Would never return if the poll waited.
		const id = await pollFinishedDownload(scenario, { mediaItemId: 'item-1' }, '01 - One.flac');

		expect(importFromQueue.mock.calls).toEqual([[id]]);
		finishImport();
	});

	it.each(PLACES)('asks the video importer for a movie: $place', async (scenario) => {
		const requestImport = vi
			.spyOn(importService, 'requestImport')
			.mockResolvedValue({ status: 'queued' });
		const importFromQueue = vi.spyOn(musicImportService, 'importFromQueue');

		const id = await pollFinishedDownload(scenario, { movieId: 'movie-1' }, 'Example.mkv');

		expect(requestImport.mock.calls).toEqual([[id]]);
		expect(importFromQueue).not.toHaveBeenCalled();
		expect(readRow(id).status).toBe('completed');
	});
});
