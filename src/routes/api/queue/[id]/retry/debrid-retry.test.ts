import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '../../../../../test/api-helper';
import { createTestDb, destroyTestDb, clearTestDb } from '../../../../../test/db-helper';
import { downloadClients, downloadQueue, movies } from '#lib/server/db/schema.js';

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

const findByInfoHash = vi.fn();
const submit = vi.fn();
vi.mock('#lib/server/downloadClients/DownloadClientManager.js', () => ({
	getDownloadClientManager: () => ({
		getDebridClientForAcquisition: async () => ({
			client: { id: 'client-1', name: 'debrid' },
			adapter: { findByInfoHash, submit }
		})
	})
}));

const { POST } = await import('./+server');
const { blocklistService } = await import('#lib/server/blocklist/BlocklistService.js');

const TITLE = 'Test.Movie.2020.German.1080p.WEB-DL.x264-GRP';
const INFO_HASH = '0123456789abcdef0123456789abcdef01234567';
const LOCAL_FAILURE = 'Import failed after 11 attempts: EACCES: permission denied';

/** Providers that can be asked by hash answer for themselves. */
const askedByHash = async () => 'provider-old';

/**
 * AllDebrid and Premiumize cannot be asked by hash. The adapter reads the
 * provider's id from the queue row, where a retry replaces it by an intent.
 */
const lookedUpInQueue = async (hash: string) => {
	const rows = await testDb.db.select().from(downloadQueue);
	const row = rows.find(
		(candidate) => candidate.infoHash === hash && !candidate.downloadId.startsWith('debrid-intent:')
	);
	return row?.downloadId ?? null;
};

/** The real handler and queue; only the provider is faked. */
describe('Queue retry API with the debrid handler', () => {
	afterAll(() => destroyTestDb(testDb));

	beforeEach(async () => {
		clearTestDb(testDb);
		findByInfoHash.mockReset().mockResolvedValue(null);
		submit.mockReset().mockResolvedValue({ providerItemId: 'provider-new' });
		await testDb.db
			.insert(movies)
			.values({ id: 'movie-1', tmdbId: 1, title: 'Test Movie', path: 'Test Movie (2020)' });
		await testDb.db.insert(downloadClients).values({
			id: 'client-1',
			name: 'debrid',
			implementation: 'alldebrid',
			host: 'localhost',
			port: 443
		});
	});

	async function insertFailedRow(downloadId = 'provider-old') {
		await testDb.db.insert(downloadQueue).values({
			id: 'queue-1',
			downloadClientId: 'client-1',
			downloadId,
			infoHash: INFO_HASH,
			magnetUrl: `magnet:?xt=urn:btih:${INFO_HASH}`,
			title: TITLE,
			protocol: 'debrid',
			status: 'failed',
			movieId: 'movie-1',
			errorMessage: LOCAL_FAILURE,
			importFailed: true
		});
	}

	function block(reason: 'bad_release' | 'download_failed') {
		blocklistService.addToBlocklist({ title: TITLE }, { movieId: 'movie-1', reason });
	}

	const retry = () => api.post(POST, undefined, { params: { id: 'queue-1' } });
	const getRow = async () => (await testDb.db.select().from(downloadQueue))[0];

	it.each([
		['is asked by hash', askedByHash],
		['is looked up in the queue', lookedUpInQueue]
	])('takes up the files of a blocklisted release where the provider %s', async (_, lookup) => {
		await insertFailedRow();
		block('bad_release');
		findByInfoHash.mockImplementation(lookup);

		expect((await retry()).status).toBe(200);
		expect(submit).not.toHaveBeenCalled();
		expect(await getRow()).toMatchObject({ status: 'queued', downloadId: 'provider-old' });
	});

	it.each([
		['does not have the files any more', 'provider-old', async () => null],
		['never confirmed the submission', `debrid-intent:${INFO_HASH}`, lookedUpInQueue]
	])('does not submit a blocklisted release again if the provider %s', async (_, id, lookup) => {
		await insertFailedRow(id);
		block('bad_release');
		findByInfoHash.mockImplementation(lookup);

		expect((await retry()).status).toBe(409);
		expect(submit).not.toHaveBeenCalled();
		expect(await getRow()).toMatchObject({ status: 'failed', errorMessage: LOCAL_FAILURE });
	});

	it('submits it again when only the download had failed', async () => {
		await insertFailedRow();
		block('download_failed');

		expect((await retry()).status).toBe(200);
		expect(submit).toHaveBeenCalledOnce();
	});
});
