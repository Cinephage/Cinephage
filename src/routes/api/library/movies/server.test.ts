import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	clearTestDb,
	createTestDb,
	destroyTestDb,
	type TestDatabase
} from '../../../../test/db-helper';
import { api } from '../../../../test/api-helper';
import { movies } from '#lib/server/db/schema.js';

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

const { GET } = await import('./+server');

describe('GET /api/library/movies', () => {
	afterAll(() => destroyTestDb(testDb));
	beforeEach(() => clearTestDb(testDb));

	it('gives the overview of each movie, as the series list does', async () => {
		testDb.db
			.insert(movies)
			.values({ tmdbId: 170, title: '28 Days Later', path: '28 Days Later', overview: 'A virus.' })
			.run();

		const { data } = await api.get<{ movies: Array<{ title: string; overview: string }> }>(GET, {
			auth: 'admin'
		});

		expect(data.movies).toMatchObject([{ title: '28 Days Later', overview: 'A virus.' }]);
	});
});
