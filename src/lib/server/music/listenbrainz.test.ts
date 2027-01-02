import { describe, expect, it, beforeEach, beforeAll, afterAll, vi } from 'vitest';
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

const { createListenBrainzClient, parseRecordingReleases, parseReleaseGroupPopularity } =
	await import('./listenbrainz.js');

beforeAll(() => clearTestDb(testDb));
beforeEach(() => {
	testDb.db.delete(schema.musicLookupCache).run();
});
afterAll(() => destroyTestDb(testDb));

describe('parseRecordingReleases', () => {
	it('maps a recording to its release and keeps a miss as null', () => {
		const parsed = parseRecordingReleases({
			'rec-a': {
				recording: { name: 'One More Time' },
				release: {
					release_group_mbid: 'rg-a',
					name: 'Discovery',
					year: 2001,
					album_artist_name: 'Daft Punk'
				}
			},
			'rec-b': { recording: { name: 'No release' } },
			'rec-c': { release: { name: 'No group id' } }
		});
		expect(parsed.get('rec-a')).toEqual({
			releaseGroupMbid: 'rg-a',
			releaseName: 'Discovery',
			year: 2001,
			albumArtistName: 'Daft Punk'
		});
		expect(parsed.get('rec-b')).toBeNull();
		expect(parsed.get('rec-c')).toBeNull();
		expect(parseRecordingReleases([]).size).toBe(0);
	});
});

describe('parseReleaseGroupPopularity', () => {
	it('keeps listen counts and treats missing counts as null', () => {
		const parsed = parseReleaseGroupPopularity([
			{ release_group_mbid: 'rg-a', total_listen_count: 123, total_user_count: 45 },
			{ release_group_mbid: 'rg-b', total_listen_count: null, total_user_count: null },
			{ total_listen_count: 5 }
		]);
		expect(parsed.get('rg-a')).toEqual({ listenCount: 123, userCount: 45 });
		expect(parsed.get('rg-b')).toBeNull();
		expect(parsed.size).toBe(2);
	});
});

describe('createListenBrainzClient', () => {
	it('looks recording releases up once and caches both hits and misses', async () => {
		const fetchImpl = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => {
			return new Response(
				JSON.stringify({
					'rec-a': { release: { release_group_mbid: 'rg-a', name: 'Album', year: 2001 } },
					'rec-b': { recording: { name: 'No release' } }
				}),
				{ status: 200 }
			);
		});
		const client = createListenBrainzClient({
			fetchImpl: fetchImpl as unknown as typeof fetch,
			now: () => 1_000_000,
			sleep: async () => {}
		});
		const first = await client.recordingReleases(['rec-a', 'rec-b']);
		expect([...first.keys()]).toEqual(['rec-a']);
		expect(first.get('rec-a')).toMatchObject({ releaseGroupMbid: 'rg-a' });
		const url = String(fetchImpl.mock.calls[0]?.[0] ?? '');
		expect(url).toContain('/1/metadata/recording/');
		expect(url).toContain('recording_mbids=rec-a%2Crec-b');
		expect(url).toContain('inc=release');

		const second = await client.recordingReleases(['rec-a', 'rec-b']);
		expect(second.size).toBe(1);
		expect(fetchImpl).toHaveBeenCalledTimes(1);
		const keys = testDb.db
			.select({ key: schema.musicLookupCache.key })
			.from(schema.musicLookupCache)
			.all()
			.map((row) => row.key)
			.sort();
		expect(keys).toEqual(['lb-rec-release:rec-a', 'lb-rec-release:rec-b']);
	});

	it('posts release group ids for popularity and caches the counts', async () => {
		const fetchImpl = vi.fn(
			async (_url: string | URL | Request, _init?: RequestInit) =>
				new Response(
					JSON.stringify([
						{ release_group_mbid: 'rg-a', total_listen_count: 500, total_user_count: 20 }
					]),
					{ status: 200, headers: { 'content-type': 'application/json' } }
				)
		);
		const client = createListenBrainzClient({
			fetchImpl: fetchImpl as unknown as typeof fetch,
			now: () => 2_000_000,
			sleep: async () => {}
		});
		const first = await client.releaseGroupPopularity(['rg-a', 'rg-b']);
		expect(first.get('rg-a')).toEqual({ listenCount: 500, userCount: 20 });
		expect(first.has('rg-b')).toBe(false);
		const [url, init] = fetchImpl.mock.calls[0] ?? [];
		expect(String(url)).toContain('/1/popularity/release-group');
		expect(init?.method).toBe('POST');
		expect(JSON.parse(String(init?.body))).toEqual({ release_group_mbids: ['rg-a', 'rg-b'] });

		await client.releaseGroupPopularity(['rg-a', 'rg-b']);
		expect(fetchImpl).toHaveBeenCalledTimes(1);
	});

	it('returns an empty map on a failed request and caches nothing', async () => {
		const fetchImpl = vi.fn(async () => new Response('', { status: 503 }));
		const client = createListenBrainzClient({
			fetchImpl: fetchImpl as unknown as typeof fetch,
			now: () => 3_000_000,
			sleep: async () => {}
		});
		expect((await client.recordingReleases(['rec-a'])).size).toBe(0);
		expect((await client.recordingReleases(['rec-a'])).size).toBe(0);
		expect(fetchImpl).toHaveBeenCalledTimes(2);
		expect(testDb.db.select().from(schema.musicLookupCache).all()).toHaveLength(0);
	});
});
