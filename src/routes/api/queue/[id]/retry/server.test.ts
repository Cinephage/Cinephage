import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import {
	createTestDb,
	destroyTestDb,
	clearTestDb,
	type TestDatabase
} from '../../../../../test/db-helper';
import { callHandler } from '../../../../../test/api-helper';
import { downloadClients, downloadQueue, mediaItems, movies } from '#lib/server/db/schema.js';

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

const mocks = vi.hoisted(() => ({
	addDownload: vi.fn(),
	getDownloads: vi.fn(),
	getClientInstance: vi.fn(),
	requestImport: vi.fn(),
	rearm: vi.fn(),
	debridRetry: vi.fn(),
	findProviderItem: vi.fn(),
	getContentPath: vi.fn(),
	isSafeRecoveryCandidate: vi.fn()
}));

vi.mock('#lib/server/downloadClients/DownloadClientManager.js', () => ({
	getDownloadClientManager: () => ({
		getClient: async () => ({ movieCategory: 'movies', tvCategory: 'tv' }),
		getClientInstance: mocks.getClientInstance
	})
}));

vi.mock('#lib/server/downloadClients/import/index.js', () => ({
	getImportService: () => ({ requestImport: mocks.requestImport })
}));

vi.mock('#lib/server/downloadClients/monitoring/index.js', () => ({
	getContentPath: mocks.getContentPath,
	buildTorrentRecoveryPath: vi.fn(() => null),
	isSafeRecoveryCandidate: mocks.isSafeRecoveryCandidate
}));

vi.mock('#lib/server/downloads/handlers/DebridHandler.js', () => ({
	DebridHandler: class {
		retry = mocks.debridRetry;
		findProviderItem = mocks.findProviderItem;
	}
}));

vi.mock('#lib/server/acquisition/AcquisitionService.js', () => ({
	acquisitionService: { rearmForQueueId: mocks.rearm, failByQueueId: vi.fn() }
}));

const { blocklistService } = await import('#lib/server/blocklist/BlocklistService.js');
const { POST } = await import('./+server');
const { RETRY_WHEN_MONITORED } =
	await import('#lib/server/downloadClients/import/unmonitored-episodes.js');
const { HELD_BACK } = await import('#lib/server/downloadClients/import/newer-library-file.js');

const TITLE = 'Test.Movie.2020.German.1080p.WEB-DL.x264-GRP';
const MISLABELLED =
	'Release title claims German audio, but the file has only English audio; the existing file with German audio was kept - automatic searches will skip this release; a new search was started';
const HONEST =
	'Not imported: the file has only English audio; the existing file with German audio was kept - automatic searches will skip this release';

type QueueRow = typeof downloadQueue.$inferInsert;
type BlocklistReason = Parameters<typeof blocklistService.addToBlocklist>[1]['reason'];

describe('Queue retry API', () => {
	let movieId: string;
	let clientId: string;

	afterAll(() => destroyTestDb(testDb));

	beforeEach(async () => {
		clearTestDb(testDb);
		vi.clearAllMocks();
		mocks.addDownload.mockResolvedValue('new-download');
		mocks.getDownloads.mockResolvedValue([]);
		mocks.getClientInstance.mockResolvedValue({
			addDownload: mocks.addDownload,
			getDownloads: mocks.getDownloads
		});
		mocks.requestImport.mockResolvedValue({ status: 'queued' });
		mocks.rearm.mockResolvedValue({ ok: true });
		mocks.debridRetry.mockResolvedValue({ success: true });
		mocks.findProviderItem.mockResolvedValue(null);
		mocks.isSafeRecoveryCandidate.mockResolvedValue(false);

		movieId = randomUUID();
		clientId = randomUUID();
		await testDb.db
			.insert(movies)
			.values({ id: movieId, tmdbId: 1, title: 'Test Movie', path: 'Test Movie (2020)' });
		await testDb.db.insert(downloadClients).values({
			id: clientId,
			name: 'Test Client',
			implementation: 'sabnzbd',
			host: 'localhost',
			port: 8080
		});
	});

	async function retry(errorMessage: string, overrides: Partial<QueueRow> = {}) {
		const id = randomUUID();
		await testDb.db.insert(downloadQueue).values({
			id,
			downloadClientId: clientId,
			downloadId: 'old-download',
			title: TITLE,
			protocol: 'usenet',
			status: 'failed',
			progress: '1',
			downloadUrl: 'http://localhost/release.nzb',
			outputPath: '/downloads/release',
			movieId,
			errorMessage,
			...overrides
		});
		return callHandler(POST, 'POST', undefined, {
			url: `http://localhost/api/queue/${id}/retry`,
			params: { id },
			auth: 'admin' as const
		});
	}

	function block(reason: BlocklistReason, message?: string) {
		blocklistService.addToBlocklist({ title: TITLE }, { movieId, reason, message });
	}

	it.each([
		['mislabelled', 'bad_release', MISLABELLED],
		['honest', 'import_failed', HONEST]
	] as const)('imports the files of a refused %s release again', async (_, reason, message) => {
		block(reason, message);
		mocks.isSafeRecoveryCandidate.mockResolvedValue(true);

		const response = await retry(message);

		expect(response.status).toBe(200);
		expect(response.data).toMatchObject({ retryMode: 'import' });
		expect(mocks.requestImport).toHaveBeenCalledOnce();
		expect(mocks.addDownload).not.toHaveBeenCalled();
	});

	it.each([
		['mislabelled', 'bad_release', MISLABELLED],
		['honest', 'import_failed', HONEST]
	] as const)('does not download a refused %s release again', async (_, reason, message) => {
		block(reason, message);

		const response = await retry(message);

		expect(response.status).toBe(409);
		expect(response.data).toMatchObject({
			success: false,
			error: expect.stringContaining(message)
		});
		expect(mocks.rearm).not.toHaveBeenCalled();
		expect(mocks.addDownload).not.toHaveBeenCalled();
	});

	it('does not send a blocklisted release to a debrid client again', async () => {
		block('bad_release', MISLABELLED);

		const response = await retry(MISLABELLED, { protocol: 'debrid' });

		expect(response.status).toBe(409);
		expect(mocks.debridRetry).not.toHaveBeenCalled();
	});

	it('imports it again from a debrid provider that still has the files', async () => {
		block('bad_release', MISLABELLED);
		mocks.findProviderItem.mockResolvedValue('provider-old');

		const response = await retry(MISLABELLED, { protocol: 'debrid' });

		expect(response.status).toBe(200);
		expect(mocks.debridRetry).toHaveBeenCalledOnce();
	});

	it('does not hold back an album for an entry about its import', async () => {
		const mediaItemId = randomUUID();
		await testDb.db.insert(mediaItems).values({ id: mediaItemId, kind: 'album', title: 'Album' });
		const message = 'ENOSPC: no space left on device';
		blocklistService.addToBlocklist({ title: TITLE }, { reason: 'import_failed', message });

		const response = await retry(message, { protocol: 'debrid', movieId: null, mediaItemId });

		expect(response.status).toBe(200);
		expect(mocks.debridRetry).toHaveBeenCalledOnce();
		expect(mocks.findProviderItem).not.toHaveBeenCalled();
	});

	it('still downloads again what the client failed to download', async () => {
		block('download_failed', 'Aborted, cannot be completed');

		const response = await retry('Aborted, cannot be completed', { progress: '0.4' });

		expect(response.status).toBe(200);
		expect(mocks.addDownload).toHaveBeenCalledOnce();
	});

	it('is not misled by an entry of a failed download next to another one', async () => {
		block('download_failed', 'Aborted, cannot be completed');
		block('bad_release', MISLABELLED);

		expect((await retry(MISLABELLED)).status).toBe(409);
		expect(mocks.addDownload).not.toHaveBeenCalled();
	});

	it.each([
		['Тихий Берег', 'Тихий.берег', true],
		['Тихий Берег / Quiet Shore (2010) BDRip', 'Quiet.Shore.2010.BDRip', true],
		['Тихий Берег 2010', 'Белая Ночь 2010', false],
		['Quiet Shore 2010 BDRip', 'Quiet.Shore.2010.BDRip', true]
	])('looks for "%s" in the client: "%s" is it: %s', async (title, name, found) => {
		mocks.getContentPath.mockReturnValueOnce('/downloads/found');
		mocks.getDownloads.mockResolvedValue([
			{ id: 'other-id', hash: 'other-id', name, size: 0, status: 'completed', progress: 1 }
		]);

		await retry('Import failed', { title, downloadId: 'lost', outputPath: null });

		expect(mocks.requestImport.mock.calls.length > 0).toBe(found);
	});

	it('answers 404 with the reason for a queue item that does not exist', async () => {
		const response = await callHandler(POST, 'POST', undefined, {
			params: { id: randomUUID() },
			auth: 'admin'
		});

		expect(response.status).toBe(404);
		expect(response.data).toEqual({ success: false, error: 'Queue item not found' });
	});

	it.each<[string, number, string, Partial<QueueRow>]>([
		[
			'an item that has not failed',
			400,
			'Cannot retry download with status: downloading',
			{ status: 'downloading' }
		],
		[
			'an item out of import attempts',
			400,
			'Max retry attempts (10) exceeded. Consider re-searching for a different release.',
			{ importAttempts: 10 }
		],
		[
			'an item with nothing to download again',
			400,
			'No download URL available for retry. Consider re-searching and grabbing again.',
			{ downloadUrl: null, progress: '0.4' }
		]
	])('keeps status and reason for %s', async (_, status, error, overrides) => {
		const response = await retry('Aborted, cannot be completed', overrides);

		expect(response.status).toBe(status);
		expect(response.data).toEqual({ success: false, error });
		expect(mocks.addDownload).not.toHaveBeenCalled();
	});

	// Only a row that was held back for a newer file gets its place back. A pack
	// left for unmonitored episodes is imported as it is: it still leaves alone
	// what the library got since the grab, and a download that holds one of its
	// episodes is no reason to refuse it.
	it.each([
		[
			'held back for a newer file in the library',
			1,
			`${HELD_BACK}, and the library got a newer file since it was grabbed. "Retry import"` +
				' tries it again and can replace that file'
		],
		[
			'left for unmonitored episodes',
			0,
			'Release did not contain any of the 1 requested episodes (2 file(s) mapped to episodes' +
				' already in the library) - automatic searches will skip this release; 2 of 2 files not' +
				' imported: their episodes are not monitored and already have a file: Test.Show.S01E01.mkv,' +
				` Test.Show.S01E02.mkv. ${RETRY_WHEN_MONITORED}`
		]
	])('imports a download again that was %s on its last attempt', async (_, rearmed, message) => {
		mocks.isSafeRecoveryCandidate.mockResolvedValue(true);

		const response = await retry(message, { importAttempts: 10, importFailed: true });

		expect(response.status).toBe(200);
		expect(response.data).toMatchObject({ retryMode: 'import' });
		expect(mocks.rearm).toHaveBeenCalledTimes(rearmed);
		const [row] = await testDb.db.select().from(downloadQueue);
		expect(row.importAttempts).toBe(0);
	});

	// The schema forbids both rows, so these two tests switch foreign keys off.
	// Only a damaged database has such a row.
	it.each([
		[
			'an item without a download client (foreign keys off)',
			400,
			'No download client associated with this queue item',
			''
		],
		[
			'an item whose download client is gone (foreign keys off)',
			404,
			'Download client not found',
			'gone'
		]
	])('keeps status and reason for %s', async (_, status, error, downloadClientId) => {
		testDb.sqlite.pragma('foreign_keys = OFF');
		try {
			const response = await retry('Aborted, cannot be completed', { downloadClientId });

			expect(response.status).toBe(status);
			expect(response.data).toEqual({ success: false, error });
		} finally {
			testDb.sqlite.pragma('foreign_keys = ON');
		}
	});

	it('keeps the reason of a 500 the route throws itself', async () => {
		mocks.getClientInstance.mockResolvedValue(undefined);

		const response = await retry('Aborted, cannot be completed');

		expect(response.status).toBe(500);
		expect(response.data).toEqual({
			success: false,
			error: 'Failed to get download client instance'
		});
	});

	it('still answers 500 with the message of any other exception', async () => {
		mocks.addDownload.mockRejectedValue(new Error('Client refused the download'));

		const response = await retry('Aborted, cannot be completed', { progress: '0.4' });

		expect(response.status).toBe(500);
		expect(response.data).toEqual({ success: false, error: 'Client refused the download' });
	});
});
