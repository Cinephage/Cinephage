/**
 * Retry of a blocklisted release at a debrid provider. AllDebrid and Premiumize
 * items can only be found through our own queue, so the provider has to confirm
 * them. Everything is real, only the replies of the provider are made up.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '../../../../../test/api-helper';
import { clearTestDb, createTestDb, destroyTestDb } from '../../../../../test/db-helper';
import { downloadClients, downloadQueue, movies } from '#lib/server/db/schema.js';
import { encryptCredential } from '#lib/server/crypto/credentialsCrypto.js';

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

const { POST } = await import('./+server');
const { blocklistService } = await import('#lib/server/blocklist/BlocklistService.js');

const CLIENT_ID = 'client-1';
const ITEM_ID = '4711';
const TITLE = 'Example.Movie.2024.1080p.WEB-DL-GROUP';
const INFO_HASH = '0123456789abcdef0123456789abcdef01234567';
const LOCAL_FAILURE = 'Import failed after 11 attempts: EACCES: permission denied';

const allDebrid = (...magnets: unknown[]) => ({ status: 'success', data: { magnets } });
const premiumize = (...transfers: unknown[]) => ({ status: 'success', transfers });

const fetchMock = vi.fn<(url: string | URL | Request) => Promise<Response>>();
const askedUrls = () => fetchMock.mock.calls.map(([url]) => String(url));
const reply = (body: unknown) =>
	fetchMock.mockImplementation(
		async () => new Response(typeof body === 'string' ? body : JSON.stringify(body))
	);

const getRow = async () => (await testDb.db.select().from(downloadQueue))[0];
const retry = () => api.post(POST, undefined, { params: { id: 'queue-1' } });

async function insertBlockedRow(
	implementation: 'alldebrid' | 'premiumize' | 'realdebrid' | 'torbox'
) {
	await testDb.db.insert(downloadClients).values({
		id: CLIENT_ID,
		name: 'debrid',
		implementation,
		enabled: true,
		host: 'localhost',
		port: 443,
		apiToken: encryptCredential('debrid-token', CLIENT_ID, 'test-token')
	});
	await testDb.db.insert(downloadQueue).values({
		id: 'queue-1',
		downloadClientId: CLIENT_ID,
		downloadId: ITEM_ID,
		infoHash: INFO_HASH,
		magnetUrl: `magnet:?xt=urn:btih:${INFO_HASH}`,
		title: TITLE,
		protocol: 'debrid',
		status: 'failed',
		movieId: 'movie-1',
		errorMessage: LOCAL_FAILURE,
		importFailed: true
	});
	blocklistService.addToBlocklist(
		{ title: TITLE },
		{ movieId: 'movie-1', reason: 'import_failed', message: LOCAL_FAILURE }
	);
}

describe('retry of a blocklisted release at a debrid provider', () => {
	beforeEach(async () => {
		clearTestDb(testDb);
		fetchMock.mockReset();
		vi.stubGlobal('fetch', fetchMock);
		await testDb.db
			.insert(movies)
			.values({ id: 'movie-1', tmdbId: 1, title: 'Example', path: 'Example (2024)' });
	});

	afterEach(() => {
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});
	afterAll(() => destroyTestDb(testDb));

	it.each([
		['AllDebrid does not list the item', 'alldebrid', allDebrid()],
		[
			'AllDebrid does not know the item',
			'alldebrid',
			{ status: 'error', error: { code: 'MAGNET_INVALID_ID', message: 'invalid id' } }
		],
		['the reply of AllDebrid cannot be read', 'alldebrid', '<html>maintenance</html>'],
		['Premiumize does not list the item', 'premiumize', premiumize({ id: 'other' })],
		['the reply of Premiumize cannot be read', 'premiumize', '<html>maintenance</html>']
	] as const)('refuses it and changes nothing when %s', async (_name, implementation, body) => {
		await insertBlockedRow(implementation);
		const before = await getRow();
		reply(body);

		const { status, data } = await retry();

		expect(status).toBe(409);
		expect(data).toMatchObject({
			success: false,
			error: expect.stringMatching(/could not be confirmed at the provider.*EACCES/)
		});
		// One question for the item, and no submission.
		expect(askedUrls()).toEqual([expect.stringMatching(/magnet\/status$|transfer\/list$/)]);
		expect(await getRow()).toEqual(before);
	});

	it.each([
		['AllDebrid', 'alldebrid', allDebrid({ id: Number(ITEM_ID), statusCode: 4, files: [] })],
		['Premiumize', 'premiumize', premiumize({ id: ITEM_ID, status: 'finished' })]
	] as const)('imports it again when %s confirms the item', async (_name, implementation, body) => {
		await insertBlockedRow(implementation);
		reply(body);

		expect((await retry()).status).toBe(200);
		expect(askedUrls()).toEqual([expect.stringMatching(/magnet\/status$|transfer\/list$/)]);
		expect(await getRow()).toMatchObject({ status: 'queued', downloadId: ITEM_ID });
	});

	it.each([
		[
			'TorBox',
			'torbox',
			{
				success: true,
				error: null,
				detail: '',
				data: [{ id: 4711, hash: INFO_HASH, download_state: 'new state' }]
			}
		],
		[
			'Real-Debrid',
			'realdebrid',
			[{ id: ITEM_ID, hash: INFO_HASH, status: 'waiting_files_selection' }]
		]
	] as const)(
		'does not ask %s twice, it was asked by hash',
		async (_name, implementation, body) => {
			await insertBlockedRow(implementation);
			reply(body);

			expect((await retry()).status).toBe(200);
			expect(askedUrls()).toEqual([expect.stringMatching(/mylist\?bypass_cache|torrents\?limit/)]);
			expect(await getRow()).toMatchObject({ status: 'queued', downloadId: ITEM_ID });
		}
	);

	it('reports a network error as such', async () => {
		vi.spyOn(Math, 'random').mockReturnValue(0); // no wait between the attempts
		await insertBlockedRow('premiumize');
		const before = await getRow();
		fetchMock.mockRejectedValue(new TypeError('fetch failed'));

		const { status, data } = await retry();

		expect(status).toBe(500);
		expect(data).toMatchObject({ success: false, error: 'Network request failed.' });
		expect(new Set(askedUrls())).toEqual(new Set([expect.stringMatching(/transfer\/list$/)]));
		expect(await getRow()).toEqual(before);
	});

	it('asks for the token when the provider rejects it', async () => {
		await insertBlockedRow('alldebrid');
		const before = await getRow();
		reply({ status: 'error', error: { code: 'AUTH_BAD_APIKEY', message: 'bad key' } });

		const { status, data } = await retry();

		expect(status).toBe(400);
		expect((data as { error: string }).error).toContain('token');
		expect(askedUrls()).toEqual([expect.stringMatching(/magnet\/status$/)]);
		expect(await getRow()).toEqual(before);
	});
});
