import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as schema from '#lib/server/db/schema.js';
import {
	createTestDb,
	destroyTestDb,
	clearTestDb,
	type TestDatabase
} from '../../../../test/db-helper.js';

const testDb: TestDatabase = createTestDb();
const summaries: unknown[] = [];

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	},
	get sqlite() {
		return testDb.sqlite;
	}
}));

vi.mock('./delivery.js', () => ({
	getNotificationDeliveryService: () => ({
		publish: async (_event: string, payload: Record<string, unknown>) => {
			summaries.push(payload.summary);
		}
	})
}));

const { publishImport } = await import('./app-events.js');

beforeEach(async () => {
	clearTestDb(testDb);
	summaries.length = 0;
	await testDb.db
		.insert(schema.movies)
		.values({ id: 'movie', tmdbId: 1, title: 'Test Movie', path: 'Test Movie' });
});

afterAll(() => destroyTestDb(testDb));

describe('import notification', () => {
	it.each([
		['without a note', undefined, 'Movie imported into the library'],
		['with a note', 'Wrong audio', 'Movie imported into the library\nWrong audio']
	])('%s', async (_label, note, summary) => {
		publishImport({ mediaType: 'movie', mediaId: 'movie', note });
		await vi.waitFor(() => expect(summaries).toEqual([summary]));
	});
});
