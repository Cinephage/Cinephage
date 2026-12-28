/**
 * A release on an album's blocklist is left out of the album, track and artist
 * searches. Real routes, search and blocklist services; only the indexer search
 * is stubbed.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestDb, destroyTestDb, clearTestDb } from '../../../test/db-helper.js';
import { callHandler } from '../../../test/api-helper.js';
import { albums, artists, mediaItems, tracks } from '#lib/server/db/schema.js';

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

const indexer = vi.hoisted(() => ({ releases: [] as Array<Record<string, unknown>> }));

vi.mock('#lib/server/indexers/IndexerManager.js', () => ({
	getIndexerManager: async () => ({
		search: async () => ({ releases: indexer.releases, indexerResults: [], searchTimeMs: 0 })
	})
}));

const { blocklistService } = await import('#lib/server/blocklist/BlocklistService.js');
const albumSearch = await import('./albums/[id]/search/+server.js');
const trackSearch = await import('./tracks/[id]/search/+server.js');
const artistSearch = await import('./artists/[id]/releases/+server.js');

const HARBOUR = 'The Paper Lanterns - Glass Harbour FLAC';
const HARBOUR_OTHER = 'The Paper Lanterns - Glass Harbour WEB FLAC';
const FERRY = 'The Paper Lanterns - Night Ferry FLAC';

function release(title: string, extra: Record<string, unknown> = {}) {
	return { title, protocol: 'usenet', size: 400_000_000, categories: [3040], ...extra };
}

function block(albumId: string, title: string, infoHash?: string) {
	blocklistService.addToBlocklist(
		{ title, infoHash, protocol: 'usenet' },
		{ albumId, reason: 'download_failed' }
	);
}

async function offered(handler: unknown, id: string): Promise<string[]> {
	const { status, data } = await callHandler<{ candidates: Array<{ title: string }> }>(
		handler as typeof albumSearch.POST,
		'POST',
		{},
		{ auth: 'admin', params: { id } }
	);
	expect(status).toBe(200);
	return data.candidates.map((candidate) => candidate.title).sort();
}

const searches = [
	['track search', trackSearch.POST, 'track-1'],
	['artist release search', artistSearch.POST, 'artist-1']
] as const;

beforeEach(() => {
	clearTestDb(testDb);
	indexer.releases = [release(HARBOUR), release(HARBOUR_OTHER)];
	testDb.db.insert(artists).values({ id: 'artist-1', name: 'The Paper Lanterns' }).run();
	for (const [n, title] of [
		[1, 'Glass Harbour'],
		[2, 'Night Ferry']
	] as const) {
		testDb.db
			.insert(mediaItems)
			.values({ id: `item-${n}`, kind: 'album', title })
			.run();
		testDb.db
			.insert(albums)
			.values({ id: `album-${n}`, mediaItemId: `item-${n}`, artistId: 'artist-1', title })
			.run();
	}
	testDb.db
		.insert(tracks)
		.values({
			id: 'track-1',
			albumId: 'album-1',
			title: 'First Light',
			discNumber: 1,
			trackNumber: 1,
			position: 1
		})
		.run();
});

afterAll(() => destroyTestDb(testDb));

describe('music release lists and the album blocklist', () => {
	it('album search leaves a blocklisted release out', async () => {
		block('album-1', HARBOUR);
		expect(await offered(albumSearch.POST, 'album-1')).toEqual([HARBOUR_OTHER]);
	});

	describe.each(searches)('%s', (_name, handler, id) => {
		it('leaves a release blocklisted for the album out and keeps the others', async () => {
			block('album-1', HARBOUR);
			expect(await offered(handler, id)).toEqual([HARBOUR_OTHER]);
		});

		it('keeps a release that is blocklisted for another album only', async () => {
			block('album-2', HARBOUR);
			expect(await offered(handler, id)).toEqual([HARBOUR, HARBOUR_OTHER]);
		});

		it('leaves out a blocklisted torrent that comes back under another name', async () => {
			block('album-1', 'The Paper Lanterns - Glass Harbour (old name)', 'a'.repeat(40));
			indexer.releases = [
				release(HARBOUR, { protocol: 'torrent', infoHash: 'a'.repeat(40) }),
				release(HARBOUR_OTHER)
			];
			expect(await offered(handler, id)).toEqual([HARBOUR_OTHER]);
		});
	});

	it('artist release search asks each release against its own album', async () => {
		indexer.releases = [release(HARBOUR), release(FERRY)];
		block('album-1', HARBOUR);
		block('album-1', FERRY);
		expect(await offered(artistSearch.POST, 'artist-1')).toEqual([FERRY]);

		block('album-2', FERRY);
		expect(await offered(artistSearch.POST, 'artist-1')).toEqual([]);
	});
});
