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
	requestImport: vi.fn(),
	rearm: vi.fn(),
	debridRetry: vi.fn(),
	findProviderItem: vi.fn(),
	isSafeRecoveryCandidate: vi.fn()
}));

vi.mock('#lib/server/downloadClients/DownloadClientManager.js', () => ({
	getDownloadClientManager: () => ({
		getClient: async () => ({ movieCategory: 'movies', tvCategory: 'tv' }),
		getClientInstance: async () => ({
			addDownload: mocks.addDownload,
			getDownloads: mocks.getDownloads
		})
	})
}));

vi.mock('#lib/server/downloadClients/import/index.js', () => ({
	getImportService: () => ({ requestImport: mocks.requestImport })
}));

vi.mock('#lib/server/downloadClients/monitoring/index.js', () => ({
	getContentPath: vi.fn(),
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
});
