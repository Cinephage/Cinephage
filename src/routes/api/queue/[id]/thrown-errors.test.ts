/**
 * What the queue item routes throw with error() has to reach the client with
 * its status, and not be turned into a 500 by their own catch blocks.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	createTestDb,
	destroyTestDb,
	clearTestDb,
	type TestDatabase
} from '../../../../test/db-helper';
import { callHandler } from '../../../../test/api-helper';
import { downloadClients, downloadQueue } from '#lib/server/db/schema.js';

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

const { GET, DELETE } = await import('./+server');

beforeEach(() => clearTestDb(testDb));

afterAll(() => destroyTestDb(testDb));

const call = (handler: typeof GET, method: string, id: string) =>
	callHandler(handler, method, undefined, {
		url: `http://localhost/api/queue/${id}`,
		params: { id },
		auth: 'admin'
	});

describe('queue item errors', () => {
	it.each([
		['GET', GET],
		['DELETE', DELETE]
	] as const)('%s answers 404 for a queue item that does not exist', async (method, handler) => {
		await expect(call(handler, method, 'missing')).rejects.toMatchObject({
			status: 404,
			body: { message: 'Queue item not found' }
		});
	});

	// The schema forbids this row, so the test switches foreign keys off. Only a
	// damaged database has such a row.
	it('DELETE answers 400 for a queue item without a download client (foreign keys off)', async () => {
		testDb.sqlite.pragma('foreign_keys = OFF');
		try {
			testDb.db
				.insert(downloadQueue)
				.values({
					id: 'queue-1',
					downloadClientId: '',
					downloadId: 'download-1',
					title: 'Example.Release'
				})
				.run();

			await expect(call(DELETE, 'DELETE', 'queue-1')).rejects.toMatchObject({
				status: 400,
				body: { message: 'Queue item is missing a download client' }
			});
		} finally {
			testDb.sqlite.pragma('foreign_keys = ON');
		}
	});

	// The client gets 500 "An unexpected error occurred" for these: the server
	// error hook replaces the text the route throws.
	it.each([
		['GET', GET, 'Failed to fetch queue item'],
		['DELETE', DELETE, 'Failed to delete queue item']
	] as const)('%s still answers 500 for any other exception', async (method, handler, message) => {
		vi.spyOn(testDb.db, 'select').mockImplementationOnce(() => {
			throw new Error('database is locked');
		});

		await expect(call(handler, method, 'queue-1')).rejects.toMatchObject({
			status: 500,
			body: { message }
		});
	});

	it('GET still answers with the item when it exists', async () => {
		testDb.db
			.insert(downloadClients)
			.values({
				id: 'client-1',
				name: 'Example Client',
				implementation: 'sabnzbd',
				host: 'localhost',
				port: 8080
			})
			.run();
		testDb.db
			.insert(downloadQueue)
			.values({
				id: 'queue-1',
				downloadClientId: 'client-1',
				downloadId: 'download-1',
				title: 'Example.Release'
			})
			.run();

		const { status, data } = await call(GET, 'GET', 'queue-1');

		expect(status).toBe(200);
		expect(data).toMatchObject({ id: 'queue-1', title: 'Example.Release' });
	});
});
