import { describe, expect, it, beforeEach, beforeAll, afterAll, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import * as schema from '#lib/server/db/schema.js';
import {
	clearTestDb,
	createTestDb,
	destroyTestDb,
	type TestDatabase
} from '../../../test/db-helper.js';

const testDb: TestDatabase = createTestDb();

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	},
	get sqlite() {
		return testDb.sqlite;
	}
}));

const { createSimilarArtistsClient, parseSimilarArtists } = await import('./similar-artists.js');

beforeAll(() => {
	clearTestDb(testDb);
});

beforeEach(() => {
	testDb.db.delete(schema.musicLookupCache).run();
});

afterAll(() => destroyTestDb(testDb));

describe('parseSimilarArtists', () => {
	it('keeps mbid, name and score, sorts by score and drops invalid rows', () => {
		const parsed = parseSimilarArtists([
			{ artist_mbid: 'b', name: 'Second', score: 10 },
			{ artist_mbid: 'a', name: 'First', score: 30 },
			{ artist_mbid: 'a', name: 'Duplicate', score: 5 },
			{ name: 'No id', score: 1 },
			null
		]);
		expect(parsed).toEqual([
			{ mbid: 'a', name: 'First', score: 30 },
			{ mbid: 'b', name: 'Second', score: 10 }
		]);
		expect(parseSimilarArtists({ error: 'nope' })).toEqual([]);
	});
});

describe('createSimilarArtistsClient', () => {
	it('fetches once and serves the answer from music_lookup_cache', async () => {
		let calls = 0;
		const fetchImpl = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => {
			calls += 1;
			return new Response(JSON.stringify([{ artist_mbid: 'x1', name: 'X', score: 12 }]), {
				status: 200
			});
		});
		const client = createSimilarArtistsClient({
			fetchImpl: fetchImpl as unknown as typeof fetch,
			now: () => 1_000_000,
			sleep: async () => {}
		});
		const first = await client.artistsFor('seed-mbid');
		expect(first).toEqual([{ mbid: 'x1', name: 'X', score: 12 }]);
		const url = String(fetchImpl.mock.calls[0]?.[0] ?? '');
		expect(url).toContain('artist_mbids=seed-mbid');
		expect(url).toContain('algorithm=');
		const second = await client.artistsFor('seed-mbid');
		expect(second).toEqual(first);
		expect(calls).toBe(1);
		const row = testDb.db
			.select()
			.from(schema.musicLookupCache)
			.where(eq(schema.musicLookupCache.key, 'similar:seed-mbid'))
			.get();
		expect(row).toBeTruthy();
	});

	it('returns null on a failed call and does not cache the failure', async () => {
		const fetchImpl = vi.fn(async () => new Response('', { status: 500 }));
		const client = createSimilarArtistsClient({
			fetchImpl: fetchImpl as unknown as typeof fetch,
			now: () => 1_000_000,
			sleep: async () => {}
		});
		expect(await client.artistsFor('seed-mbid')).toBeNull();
		expect(await client.artistsFor('seed-mbid')).toBeNull();
		expect(fetchImpl).toHaveBeenCalledTimes(2);
		expect(testDb.db.select().from(schema.musicLookupCache).all()).toHaveLength(0);
	});

	it('spaces requests one second apart across artists', async () => {
		const waited: number[] = [];
		const fetchImpl = vi.fn(async () => new Response('[]', { status: 200 }));
		const client = createSimilarArtistsClient({
			fetchImpl: fetchImpl as unknown as typeof fetch,
			now: () => 5_000_000,
			sleep: async (ms) => {
				waited.push(ms);
			}
		});
		await client.artistsFor('one');
		await client.artistsFor('two');
		await client.artistsFor('three');
		expect(waited).toEqual([1000, 2000]);
	});
});
