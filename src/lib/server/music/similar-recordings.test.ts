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

const { createSimilarRecordingsClient, parseSimilarRecordings } =
	await import('./similar-recordings.js');

beforeAll(() => clearTestDb(testDb));
beforeEach(() => {
	testDb.db.delete(schema.musicLookupCache).run();
});
afterAll(() => destroyTestDb(testDb));

describe('parseSimilarRecordings', () => {
	it('keeps valid entries, sorts by score, dedupes and drops invalid rows', () => {
		const parsed = parseSimilarRecordings([
			{
				recording_mbid: 'b',
				recording_name: 'Quiet',
				artist_credit_name: 'Two',
				release_name: 'B',
				score: 10
			},
			{
				recording_mbid: 'a',
				recording_name: 'Loud',
				artist_credit_name: 'One',
				release_mbid: 'rel-a',
				score: 50
			},
			{ recording_mbid: 'a', recording_name: 'Duplicate', score: 99 },
			{ recording_mbid: 'c', score: 5 },
			null
		]);
		expect(parsed).toEqual([
			{
				recordingMbid: 'a',
				title: 'Loud',
				artistName: 'One',
				releaseName: null,
				releaseMbid: 'rel-a',
				score: 50
			},
			{
				recordingMbid: 'b',
				title: 'Quiet',
				artistName: 'Two',
				releaseName: 'B',
				releaseMbid: null,
				score: 10
			}
		]);
		expect(parseSimilarRecordings({ error: 'nope' })).toEqual([]);
	});
});

describe('createSimilarRecordingsClient', () => {
	it('fetches once and serves the answer from music_lookup_cache', async () => {
		let calls = 0;
		const fetchImpl = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => {
			calls += 1;
			return new Response(
				JSON.stringify([
					{
						recording_mbid: 'r1',
						recording_name: 'Neighbour',
						artist_credit_name: 'Some Artist',
						score: 7
					}
				]),
				{ status: 200 }
			);
		});
		const client = createSimilarRecordingsClient({
			fetchImpl: fetchImpl as unknown as typeof fetch,
			now: () => 1_000_000,
			sleep: async () => {}
		});
		const first = await client.forRecording('seed-rec');
		expect(first).toEqual([
			{
				recordingMbid: 'r1',
				title: 'Neighbour',
				artistName: 'Some Artist',
				releaseName: null,
				releaseMbid: null,
				score: 7
			}
		]);
		const url = String(fetchImpl.mock.calls[0]?.[0] ?? '');
		expect(url).toContain('recording_mbids=seed-rec');
		expect(url).toContain('algorithm=');
		const second = await client.forRecording('seed-rec');
		expect(second).toEqual(first);
		expect(calls).toBe(1);
		const row = testDb.db
			.select()
			.from(schema.musicLookupCache)
			.where(eq(schema.musicLookupCache.key, 'similar-rec:seed-rec'))
			.get();
		expect(row).toBeTruthy();
	});

	it('returns null on a failed call and does not cache the failure', async () => {
		const fetchImpl = vi.fn(async () => new Response('', { status: 500 }));
		const client = createSimilarRecordingsClient({
			fetchImpl: fetchImpl as unknown as typeof fetch,
			now: () => 1_000_000,
			sleep: async () => {}
		});
		expect(await client.forRecording('seed-rec')).toBeNull();
		expect(await client.forRecording('seed-rec')).toBeNull();
		expect(fetchImpl).toHaveBeenCalledTimes(2);
		expect(testDb.db.select().from(schema.musicLookupCache).all()).toHaveLength(0);
	});

	it('spaces requests one second apart', async () => {
		const waited: number[] = [];
		const fetchImpl = vi.fn(async () => new Response('[]', { status: 200 }));
		const client = createSimilarRecordingsClient({
			fetchImpl: fetchImpl as unknown as typeof fetch,
			now: () => 5_000_000,
			sleep: async (ms) => {
				waited.push(ms);
			}
		});
		await client.forRecording('one');
		await client.forRecording('two');
		await client.forRecording('three');
		expect(waited).toEqual([1000, 2000]);
	});
});
