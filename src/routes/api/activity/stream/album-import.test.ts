/**
 * What the activity stream sends when an album import ends, for every way an
 * import of a queue row starts. The stream, routes, poll, importer, database
 * and files are real; only the download client is faked.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTestDb, clearTestDb, destroyTestDb } from '../../../../test/db-helper';
import { callHandler } from '../../../../test/api-helper';
import {
	albums,
	artists,
	downloadClients,
	downloadQueue,
	importFailures,
	mediaItems,
	movies,
	rootFolders
} from '#lib/server/db/schema.js';
import type { DownloadInfo } from '#lib/server/downloadClients/core/interfaces.js';
import type { UnifiedActivity } from '#lib/types/activity.js';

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

const getDownloads = vi.fn<() => Promise<DownloadInfo[]>>();
vi.mock('#lib/server/downloadClients/DownloadClientManager.js', () => {
	const instance = { getDownloads: () => getDownloads(), getDownload: async () => null };
	return {
		getDownloadClientManager: () => ({
			getClientInstance: async () => instance,
			getEnabledClients: async () => [
				{ client: testDb.db.select().from(downloadClients).get(), instance }
			]
		})
	};
});

const { GET } = await import('./+server');
const queueRetry = await import('../../queue/[id]/retry/+server');
const albumImport = await import('../../music/albums/[id]/import/+server');
const reportRetry = await import('../../reports/import-failures/[id]/retry/+server');
const { downloadMonitor } = await import('#lib/server/downloadClients/monitoring/index.js');
const { musicImportService } = await import('#lib/server/music/MusicImportService.js');

const imported: string[] = [];
const failed: string[] = [];
downloadMonitor.on('queue:imported', (item) => imported.push(item.id));
downloadMonitor.on('queue:failed', (item) => failed.push(item.id));

let baseDir: string;
let job: string;
let updates: UnifiedActivity[];
let closeStream: () => Promise<void>;

/** Listens as the activity page does and collects the rows it is sent. */
async function openStream() {
	const response = (await GET({} as never)) as Response;
	const reader = response.body!.getReader();
	const decoder = new TextDecoder();
	let text = '';
	const reading = (async () => {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) return;
			text += decoder.decode(value);
			const messages = text.split('\n\n');
			text = messages.pop()!;
			for (const message of messages) {
				const [event, data] = message.split('\n');
				if (event === 'event: activity:updated') updates.push(JSON.parse(data.slice(6)));
			}
		}
	})();
	closeStream = async () => {
		await reader.cancel();
		await reading;
	};
}

const row = () => testDb.db.select().from(downloadQueue).get()!;

function addAlbumRow(values: Partial<typeof downloadQueue.$inferInsert> = {}) {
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
			mediaItemId: 'item-1',
			...values
		})
		.run();
}

beforeEach(async () => {
	clearTestDb(testDb);
	imported.length = 0;
	failed.length = 0;
	updates = [];
	getDownloads.mockReset().mockResolvedValue([]);

	baseDir = await mkdtemp(join(tmpdir(), 'music-stream-'));
	job = join(baseDir, 'complete', 'music', 'Example.Release');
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
			year: 2001,
			rootFolderId: 'root-1'
		})
		.run();
	await openStream();
});

afterEach(async () => {
	// The poll hands a finished download to the importer and does not wait for it.
	// The row says "imported" before that import has ended, and the next case uses
	// the same queue id.
	await vi.waitFor(() => expect(musicImportService.isImporting('queue-1')).toBe(false), {
		timeout: 10_000
	});
	await closeStream();
	await rm(baseDir, { recursive: true, force: true });
});
afterAll(() => destroyTestDb(testDb));

const albumRow = {
	id: 'queue-queue-1',
	mediaType: 'album',
	mediaId: 'album-1',
	mediaTitle: 'Example Album',
	mediaYear: 2001,
	artistId: 'artist-1',
	artistName: 'Example Artist'
};

/** The import told the listeners once, and the page got the album's row. */
async function expectImportedOnce() {
	expect(row().status).toBe('imported');
	await vi.waitFor(() =>
		expect(updates.filter((update) => update.status === 'imported')).toEqual([
			expect.objectContaining(albumRow)
		])
	);
	expect(imported).toEqual(['queue-1']);
	expect(failed).toEqual([]);
}

describe('activity stream when an album import ends', () => {
	it('after the automatic import of a finished download', async () => {
		addAlbumRow({ status: 'downloading' });
		getDownloads.mockResolvedValue([
			{
				id: 'job-1',
				hash: 'job-1',
				name: 'Example.Release',
				status: 'completed',
				progress: 1,
				size: 100 * 1024,
				downloadSpeed: 0,
				uploadSpeed: 0,
				savePath: job,
				contentPath: job
			} as DownloadInfo
		]);

		await (downloadMonitor as unknown as { pollClients(): Promise<void> }).pollClients();
		await vi.waitFor(() => expect(row().status).toBe('imported'), { timeout: 10_000 });

		await expectImportedOnce();
	});

	it('after Retry in the queue', async () => {
		addAlbumRow({ status: 'failed', importFailed: true, progress: '1' });

		const { data } = await callHandler(queueRetry.POST, 'POST', undefined, {
			auth: 'admin',
			params: { id: 'queue-1' }
		});

		expect(data).toMatchObject({ retryMode: 'import', importStatus: 'imported' });
		await expectImportedOnce();
	});

	it('after the album import route', async () => {
		addAlbumRow();

		const { status } = await callHandler(
			albumImport.POST,
			'POST',
			{},
			{
				auth: 'admin',
				params: { id: 'album-1' }
			}
		);

		expect(status).toBe(201);
		await expectImportedOnce();
	});

	it('after the retry on the reports page', async () => {
		addAlbumRow({ status: 'failed' });
		testDb.db
			.insert(importFailures)
			.values({
				id: 'failure-1',
				releaseTitle: 'Example.Release',
				sourcePath: job,
				downloadClientId: 'client-1',
				failureStage: 'transfer',
				reason: 'transfer_failed'
			})
			.run();

		const { data } = await callHandler(reportRetry.POST, 'POST', undefined, {
			auth: 'admin',
			params: { id: 'failure-1' }
		});

		expect(data).toMatchObject({ importStatus: 'imported' });
		await expectImportedOnce();
	});

	it('keeps the album name on the row of a failed import', async () => {
		addAlbumRow({ outputPath: join(baseDir, 'complete', 'music', 'Not.There') });

		await expect(musicImportService.importFromQueue('queue-1')).rejects.toThrow('Not a folder');

		await vi.waitFor(() =>
			expect(updates).toEqual([expect.objectContaining({ ...albumRow, status: 'failed' })])
		);
		expect(failed).toEqual(['queue-1']);
		expect(imported).toEqual([]);
	});

	it('sends nothing for a dry run or a second import', async () => {
		addAlbumRow();

		await musicImportService.importFromQueueForAlbum('album-1', { dryRun: true });
		expect(imported).toEqual([]);
		await musicImportService.importFromQueue('queue-1');
		await musicImportService.importFromQueue('queue-1');

		await expectImportedOnce();
	});

	it('still names a movie on the row of a movie', async () => {
		testDb.db
			.insert(movies)
			.values({ id: 'movie-1', tmdbId: 1, title: 'Example Movie', year: 2002, path: 'Example' })
			.run();
		addAlbumRow({ mediaItemId: null, movieId: 'movie-1' });

		await downloadMonitor.markImported('queue-1', baseDir, 'usenet');

		await vi.waitFor(() =>
			expect(updates).toEqual([
				expect.objectContaining({
					mediaType: 'movie',
					mediaId: 'movie-1',
					mediaTitle: 'Example Movie',
					mediaYear: 2002,
					status: 'imported'
				})
			])
		);
	});
});
