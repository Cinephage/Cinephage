/**
 * Retrying a failed album row while another download of the album is in the
 * queue. The route, the music importer and the debrid handler run for real on an
 * in-memory database and real folders. The download client and the debrid
 * provider are stand-ins.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import {
	createTestDb,
	destroyTestDb,
	clearTestDb,
	type TestDatabase
} from '../../../../../test/db-helper';
import { callHandler } from '../../../../../test/api-helper';
import {
	albums,
	artists,
	downloadClients,
	downloadQueue,
	mediaItems,
	movies,
	rootFolders
} from '#lib/server/db/schema.js';
import type { DownloadInfo } from '#lib/server/downloadClients/core/interfaces.js';
import type { QueueStatus } from '#lib/types/queue.js';

const testDb: TestDatabase = createTestDb();

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	},
	get sqlite() {
		return testDb.sqlite;
	},
	initializeDatabase: vi.fn().mockResolvedValue(undefined)
}));

let reported: DownloadInfo[] = [];
const addDownload = vi.fn();
const retryDownload = vi.fn();
const findByInfoHash = vi.fn();
const submit = vi.fn();
vi.mock('#lib/server/downloadClients/DownloadClientManager.js', () => ({
	getDownloadClientManager: () => ({
		getClientInstance: async () => ({
			getDownloads: async () => reported,
			addDownload,
			retryDownload
		}),
		getClient: async (id: string) =>
			testDb.db.select().from(downloadClients).where(eq(downloadClients.id, id)).get(),
		getDebridClientForAcquisition: async () => ({
			client: { id: 'client-1', name: 'Example Client' },
			adapter: { findByInfoHash, submit }
		})
	})
}));

const { POST } = await import('./+server');
// The route loads these on demand; loaded here, their import time is not a test's.
const { musicImportService } = await import('#lib/server/music/MusicImportService.js');
await import('#lib/server/music/MusicGrabService.js');

const CLIENT_ID = 'client-1';
const QUEUE_ID = 'queue-1';
const RELEASE = 'Example.Release';
const INFO_HASH = '0123456789abcdef0123456789abcdef01234567';
const REFUSAL = {
	success: false,
	error: 'Another download of this album is still in the queue. Wait for it or remove it first.'
};

let baseDir: string;
/** The client's completed folder as this host sees it. */
let complete: string;

beforeEach(async () => {
	clearTestDb(testDb);
	vi.clearAllMocks();
	addDownload.mockResolvedValue('new-id');
	retryDownload.mockResolvedValue(undefined);
	findByInfoHash.mockResolvedValue(null);
	submit.mockResolvedValue({ providerItemId: 'provider-new' });
	reported = [];
	baseDir = await mkdtemp(join(tmpdir(), 'cinephage-queue-retry-'));
	complete = join(baseDir, 'complete');
	testDb.db
		.insert(downloadClients)
		.values({
			id: CLIENT_ID,
			name: 'Example Client',
			implementation: 'qbittorrent',
			host: 'localhost',
			port: 8080,
			downloadPathLocal: complete,
			downloadPathRemote: '/remote',
			movieCategory: 'movies',
			tvCategory: 'tv',
			categoryMap: { music: 'music' }
		})
		.run();
	testDb.db
		.insert(rootFolders)
		.values({ id: 'root-1', name: 'Music', path: join(baseDir, 'library'), mediaType: 'music' })
		.run();
	testDb.db.insert(artists).values({ id: 'artist-1', name: 'Example Artist' }).run();
	for (const n of [1, 2]) {
		testDb.db
			.insert(mediaItems)
			.values({ id: `item-${n}`, kind: 'album', title: `Example Album ${n}`, year: 2020 })
			.run();
		testDb.db
			.insert(albums)
			.values({
				id: `album-${n}`,
				mediaItemId: `item-${n}`,
				artistId: 'artist-1',
				title: `Example Album ${n}`,
				year: 2020,
				rootFolderId: 'root-1',
				hasFile: false
			})
			.run();
	}
	testDb.db.insert(movies).values({ id: 'movie-1', tmdbId: 1, title: 'Example', path: 'x' }).run();
});

afterEach(async () => {
	vi.restoreAllMocks();
	await rm(baseDir, { recursive: true, force: true });
});

afterAll(() => destroyTestDb(testDb));

function insertFailedRow(values: Partial<typeof downloadQueue.$inferInsert> = {}) {
	testDb.db
		.insert(downloadQueue)
		.values({
			id: QUEUE_ID,
			downloadClientId: CLIENT_ID,
			downloadId: 'old-id',
			title: RELEASE,
			mediaItemId: 'item-1',
			protocol: 'usenet',
			downloadUrl: 'http://indexer.example/release.nzb',
			status: 'failed',
			progress: '0.4',
			errorMessage: 'ENOSPC: no space left on device',
			...values
		})
		.run();
}

function insertOtherRow(status: QueueStatus, mediaItemId = 'item-1') {
	testDb.db
		.insert(downloadQueue)
		.values({
			id: 'queue-2',
			downloadClientId: CLIENT_ID,
			downloadId: 'other-id',
			title: 'Other.Release',
			mediaItemId,
			protocol: 'torrent',
			status
		})
		.run();
}

function readRow() {
	return testDb.db.select().from(downloadQueue).where(eq(downloadQueue.id, QUEUE_ID)).get()!;
}

const retry = () =>
	callHandler<Record<string, unknown>>(POST, 'POST', undefined, {
		params: { id: QUEUE_ID },
		auth: 'admin'
	});

describe('retry of an album while another download of it is in the queue', () => {
	it.each<QueueStatus>([
		'queued',
		'downloading',
		'stalled',
		'awaiting',
		'paused',
		'completed',
		'postprocessing',
		'seeding'
	])('does not download again while the other one is %s', async (status) => {
		insertFailedRow();
		insertOtherRow(status);
		const before = readRow();

		const { status: code, data } = await retry();

		expect(code).toBe(409);
		expect(data).toEqual(REFUSAL);
		expect(retryDownload).not.toHaveBeenCalled();
		expect(addDownload).not.toHaveBeenCalled();
		expect(readRow()).toEqual(before);
	});

	it.each([
		{ path: 'the finished download the client reports', inClient: true },
		{ path: 'a rebuilt path', inClient: false }
	])('does not import from $path', async ({ inClient }) => {
		const folder = join(complete, 'music', RELEASE);
		await mkdir(folder, { recursive: true });
		await writeFile(join(folder, '01 - One.flac'), Buffer.alloc(100 * 1024, 1));
		if (inClient) {
			reported = [
				{
					id: 'old-id',
					hash: 'old-id',
					name: RELEASE,
					progress: 1,
					status: 'seeding',
					size: 100 * 1024,
					downloadSpeed: 0,
					uploadSpeed: 0,
					savePath: '/remote/music',
					contentPath: `/remote/music/${RELEASE}`,
					canMoveFiles: false,
					canBeRemoved: false
				}
			];
		}
		insertFailedRow({
			protocol: 'torrent',
			progress: '1',
			outputPath: inClient ? null : join(baseDir, 'incomplete', RELEASE),
			errorMessage: 'No linked movie or series'
		});
		insertOtherRow('downloading');
		const before = readRow();
		const importFolder = vi.spyOn(musicImportService, 'importFolder');

		const { status, data } = await retry();

		expect(status).toBe(409);
		expect(data).toEqual(REFUSAL);
		expect(importFolder).not.toHaveBeenCalled();
		await expect(access(join(baseDir, 'library'))).rejects.toThrow();
		expect(readRow()).toEqual(before);
	});

	it('does not ask the debrid provider', async () => {
		insertFailedRow({
			protocol: 'debrid',
			downloadId: 'provider-old',
			downloadUrl: null,
			infoHash: INFO_HASH,
			magnetUrl: `magnet:?xt=urn:btih:${INFO_HASH}`
		});
		insertOtherRow('downloading');
		const before = readRow();

		const { status, data } = await retry();

		expect(status).toBe(409);
		expect(data).toEqual(REFUSAL);
		expect(findByInfoHash).not.toHaveBeenCalled();
		expect(submit).not.toHaveBeenCalled();
		expect(readRow()).toEqual(before);
	});

	it.each<QueueStatus>(['failed', 'removed', 'imported'])(
		'control: downloads again when the other row of the album is %s',
		async (status) => {
			insertFailedRow();
			insertOtherRow(status);

			const { status: code } = await retry();

			expect(code).toBe(200);
			expect(addDownload).toHaveBeenCalledOnce();
			expect(readRow()).toMatchObject({ status: 'queued', downloadId: 'new-id' });
		}
	);

	it('control: downloads again while another album is downloading', async () => {
		insertFailedRow();
		insertOtherRow('downloading', 'item-2');

		const { status } = await retry();

		expect(status).toBe(200);
		expect(addDownload).toHaveBeenCalledOnce();
		expect(readRow()).toMatchObject({ status: 'queued', downloadId: 'new-id' });
	});

	it('control: downloads a film again while an album is downloading', async () => {
		insertFailedRow({ mediaItemId: null, movieId: 'movie-1' });
		insertOtherRow('downloading');

		const { status } = await retry();

		expect(status).toBe(200);
		expect(addDownload).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ category: 'movies' })
		);
		expect(readRow()).toMatchObject({ status: 'queued', downloadId: 'new-id' });
	});
});
