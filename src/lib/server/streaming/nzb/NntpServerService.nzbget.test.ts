/**
 * The import of news servers from NZBGet: the real client on NZBGet's answer to
 * `config`, and the real service on a test database.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestDb, destroyTestDb } from '../../../../test/db-helper.js';
import { stubNzbget } from '../../../../test/fixtures/nzbget.js';
import { downloadClients, nntpServers } from '#lib/server/db/schema.js';
import { NZBGetClient } from '#lib/server/downloadClients/nzbget/NZBGetClient.js';
import { getNntpServerService } from './NntpServerService.js';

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

/** Usenet clients that the sync asks after NZBGet. */
const otherClients = vi.hoisted((): unknown[] => []);

vi.mock('#lib/server/downloadClients/DownloadClientManager.js', () => ({
	getDownloadClientManager: () => ({
		getEnabledClientsForProtocol: async () => [
			{
				client: { id: 'nzbget', name: 'NZBGet' },
				instance: new NZBGetClient({ host: 'localhost', port: 6789, useSsl: false })
			},
			...otherClients
		]
	})
}));

/** One `ServerN` block. */
type Block = Record<string, string>;

const off: Block = { Active: 'no', Port: '119', Encryption: 'no' };
const on: Block = { Active: 'yes', Port: '563', Encryption: 'yes' };

/** Sync from an NZBGet that has these servers, numbered in this order. */
async function sync(...blocks: Block[]) {
	const options = blocks.flatMap((block, i) =>
		Object.entries({ Host: 'news.example', Connections: '8', ...block }).map(([key, Value]) => ({
			Name: `Server${i + 1}.${key}`,
			Value
		}))
	);
	stubNzbget({ config: options });
	await getNntpServerService().syncFromDownloadClients();
	return testDb.db.select().from(nntpServers).all();
}

beforeEach(() => {
	testDb.db.delete(nntpServers).run();
	testDb.db.delete(downloadClients).run();
	testDb.db
		.insert(downloadClients)
		.values({ id: 'nzbget', name: 'NZBGet', implementation: 'nzbget', host: 'localhost', port: 1 })
		.run();
});
afterEach(() => {
	otherClients.length = 0;
	vi.unstubAllGlobals();
});
afterAll(() => destroyTestDb(testDb));

describe('news servers of one host imported from NZBGet', () => {
	const usable = { port: 563, useSsl: true, enabled: true };

	it('takes the server NZBGet uses when a switched off one comes first', async () => {
		expect(await sync(off, on)).toMatchObject([usable]);
	});

	it('takes the server NZBGet uses when it comes first (control)', async () => {
		expect(await sync(on, off)).toMatchObject([usable]);
	});

	it('takes a server without an Active line, not a switched off one before it', async () => {
		expect(await sync(off, { Port: '563', Encryption: 'yes' })).toMatchObject([usable]);
	});

	// Imported switched off for its masked credentials, yet NZBGet uses it.
	it('takes a used server with masked credentials, not a switched off one', async () => {
		const masked = { ...on, Username: '***', Password: '***' };

		expect(await sync(off, masked)).toMatchObject([{ port: 563, useSsl: true, enabled: false }]);
	});

	it('takes the first of two servers NZBGet uses (control)', async () => {
		expect(await sync({ ...on, Port: '443' }, on)).toMatchObject([{ port: 443, enabled: true }]);
	});

	it('imports neither of two switched off servers', async () => {
		expect(await sync(off, { ...off, Port: '443' })).toEqual([]);
	});

	it('imports only the used one when the host names differ in letter case', async () => {
		expect(await sync(off, { ...on, Host: 'News.Example' })).toMatchObject([
			{ host: 'News.Example', ...usable }
		]);
	});

	it('takes a server that was switched on after an earlier sync', async () => {
		await sync(off);

		expect(await sync({ ...off, Active: 'yes' })).toMatchObject([{ port: 119, enabled: true }]);
	});

	it('leaves the host to another client that uses it', async () => {
		otherClients.push({
			client: { id: 'nzbget', name: 'Other client' },
			instance: {
				getNntpServers: async () => [
					{ name: 'other', host: 'news.example', maxConnections: 8, priority: 0, ...usable }
				]
			}
		});

		expect(await sync(off)).toMatchObject([{ name: 'other', ...usable }]);
	});
});
