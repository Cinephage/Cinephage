import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestDb, destroyTestDb, type TestDatabase } from '../../../../test/db-helper';
import { api } from '../../../../test/api-helper';
import { movies, series } from '#lib/server/db/schema.js';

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
const { escapeLikePattern } = await import('#lib/server/library/quick-search.js');

type SearchBody = {
	movies: { id: string; title: string; hasFile: boolean }[];
	series: { id: string; title: string; hasFile: boolean }[];
};

function search(query: string, auth: 'admin' | 'user' | false = 'user') {
	return api.get(GET, {
		url: `http://localhost/api/library/search?q=${encodeURIComponent(query)}`,
		auth
	}) as Promise<{ status: number; data: SearchBody }>;
}

describe('GET /api/library/search', () => {
	beforeEach(() => {
		testDb.db.delete(movies).run();
		testDb.db.delete(series).run();
		testDb.db
			.insert(movies)
			.values([
				{ id: 'm-1', tmdbId: 1, title: 'The Matrix Reloaded', path: 'a', hasFile: false },
				{ id: 'm-2', tmdbId: 2, title: 'Matrix', path: 'b', hasFile: true },
				{ id: 'm-3', tmdbId: 3, title: 'Animatrix Stories', path: 'c' },
				{
					id: 'm-4',
					tmdbId: 4,
					title: 'Le Fabuleux Destin',
					originalTitle: 'Amélie',
					path: 'd'
				},
				{ id: 'm-5', tmdbId: 5, title: '100% Wolf', path: 'e' },
				{ id: 'm-6', tmdbId: 6, title: '1000 Wolves', path: 'f' }
			])
			.run();
		testDb.db
			.insert(series)
			.values([
				{ id: 's-1', tmdbId: 10, title: 'Matrix Show', path: 's', episodeFileCount: 3 },
				{ id: 's-2', tmdbId: 11, title: 'Other', path: 't' }
			])
			.run();
	});

	afterAll(() => destroyTestDb(testDb));

	it('requires a signed-in user', async () => {
		const { status } = await search('matrix', false);
		expect(status).toBe(401);
	});

	it('ranks exact, then prefix, then substring matches, case-insensitively', async () => {
		const { status, data } = await search('MATRIX');
		expect(status).toBe(200);
		expect(data.movies.map((m) => m.id)).toEqual(['m-2', 'm-3', 'm-1']);
		expect(data.movies[0].hasFile).toBe(true);
		expect(data.series).toEqual([expect.objectContaining({ id: 's-1', hasFile: true })]);
	});

	it('matches the original title too', async () => {
		const { data } = await search('amélie');
		expect(data.movies.map((m) => m.id)).toEqual(['m-4']);
	});

	it('treats LIKE wildcards in the query literally', async () => {
		const { data } = await search('100%');
		expect(data.movies.map((m) => m.id)).toEqual(['m-5']);
		expect(escapeLikePattern('a_b%c\\')).toBe('a\\_b\\%c\\\\');
	});

	it('returns nothing for a blank query', async () => {
		const { status, data } = await search('   ');
		expect(status).toBe(200);
		expect(data).toEqual({ movies: [], series: [] });
	});

	it('rejects an out-of-range limit', async () => {
		const { status } = await api.get(GET, {
			url: 'http://localhost/api/library/search?q=a&limit=500',
			auth: 'user'
		});
		expect(status).toBe(400);
	});
});
