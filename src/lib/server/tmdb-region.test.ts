import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestDb, destroyTestDb, type TestDatabase } from '../../test/db-helper.js';
import { languageSettings, settings } from '#lib/server/db/schema.js';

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

const { tmdb } = await import('./tmdb.js');

describe('the region of a TMDB request', () => {
	const fetchMock = vi.fn(async (_url: string) => Response.json({ results: [] }));
	const regionOf = async (endpoint: string) => {
		await tmdb.fetch(endpoint);
		return new URL(fetchMock.mock.calls.at(-1)![0]).searchParams.get('region');
	};

	beforeEach(() => {
		testDb.db.delete(settings).run();
		testDb.db.delete(languageSettings).run();
		testDb.db.insert(settings).values({ key: 'tmdb_api_key', value: 'key' }).run();
		testDb.db.insert(languageSettings).values({ region: 'FR' }).run();
		tmdb.invalidateSettings();
		vi.stubGlobal('fetch', fetchMock);
	});
	afterAll(() => {
		vi.unstubAllGlobals();
		destroyTestDb(testDb);
	});

	it('is the one of the settings unless the caller names another or none', async () => {
		expect(await regionOf('/discover/movie?page=1')).toBe('FR');
		expect(await regionOf('/discover/movie?page=2&region=US')).toBe('US');
		expect(await regionOf('/discover/movie?page=3&region=')).toBeNull();
	});
});
