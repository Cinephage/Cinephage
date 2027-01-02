/**
 * The seed goals an album torrent is added with. The real search, grab service,
 * client manager and aria2 client run on a test database; only the indexers and
 * the calls to aria2 are mocked.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearTestDb, createTestDb, destroyTestDb } from '../../../test/db-helper.js';
import {
	albums,
	artists,
	downloadClients,
	downloadQueue,
	mediaItems
} from '#lib/server/db/schema.js';

const testDb = createTestDb();
const indexers = vi.hoisted(() => ({
	torrent: {} as { minimumRatio?: number; minimumSeedTime?: number },
	settings: {} as { seedRatio?: string; seedTime?: number }
}));

const HASH = '0123456789abcdef0123456789abcdef01234567';

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	},
	get sqlite() {
		return testDb.sqlite;
	},
	initializeDatabase: vi.fn().mockResolvedValue(undefined)
}));
vi.mock('#lib/server/indexers/IndexerManager.js', () => ({
	getIndexerManager: async () => ({
		getIndexer: async () => ({ definitionId: 'tracker', ...indexers.settings }),
		getDefinition: () => undefined,
		getIndexerInstance: async () => undefined,
		search: async () => ({
			releases: [
				{
					title: 'Example Artist - Example Album (2020) [FLAC]',
					guid: 'release-1',
					indexerId: 'indexer-1',
					protocol: 'torrent',
					magnetUrl: `magnet:?xt=urn:btih:${HASH}`,
					infoHash: HASH,
					categories: [3040],
					torrent: indexers.torrent
				}
			],
			indexerResults: [],
			searchTimeMs: 0
		})
	})
}));

const { musicGrabService } = await import('./MusicGrabService.js');

/** The options aria2 was given with the release. */
let options: Record<string, unknown> | undefined;

beforeEach(() => {
	clearTestDb(testDb);
	testDb.db.insert(mediaItems).values({ id: 'item-1', kind: 'album', title: 'Example' }).run();
	testDb.db.insert(artists).values({ id: 'artist-1', name: 'Example Artist' }).run();
	testDb.db
		.insert(albums)
		.values({ id: 'album-1', mediaItemId: 'item-1', artistId: 'artist-1', title: 'Example Album' })
		.run();
	indexers.torrent = {};
	indexers.settings = {};
	options = undefined;
	vi.stubGlobal(
		'fetch',
		vi.fn(async (_url: unknown, init: { body: string }) => {
			const { method, params } = JSON.parse(init.body) as { method: string; params: unknown[] };
			if (method === 'aria2.addUri') options = params[1] as Record<string, unknown>;
			const result = method === 'aria2.addUri' ? '2089b05ecca3d829' : [];
			return Response.json({ jsonrpc: '2.0', result });
		})
	);
});
afterEach(() => vi.unstubAllGlobals());
afterAll(() => destroyTestDb(testDb));

async function grab(goals: { seedRatioLimit?: string; seedTimeLimit?: number }) {
	testDb.db
		.insert(downloadClients)
		.values({
			id: 'client-1',
			name: 'aria2',
			implementation: 'aria2',
			host: 'localhost',
			port: 6800,
			...goals
		})
		.run();
	await musicGrabService.grabAlbum('album-1', { releaseGuid: 'release-1' });
	return options;
}

describe('the seed goals of an album torrent', () => {
	it('are those of the download client', async () => {
		expect(await grab({ seedRatioLimit: '1.5', seedTimeLimit: 95 })).toEqual({
			'seed-ratio': '1.5',
			'seed-time': '95'
		});
	});

	it('are those the tracker asks for this release, over the ones of the client', async () => {
		indexers.torrent = { minimumRatio: 2, minimumSeedTime: 4320 };

		expect(await grab({ seedRatioLimit: '1', seedTimeLimit: 95 })).toEqual({
			'seed-ratio': '2',
			'seed-time': '4320'
		});
	});

	it('are those set on the indexer, over the ones of the client', async () => {
		indexers.settings = { seedRatio: '3', seedTime: 600 };

		expect(await grab({ seedRatioLimit: '1', seedTimeLimit: 95 })).toEqual({
			'seed-ratio': '3',
			'seed-time': '600'
		});
	});

	it('are left out when nobody set one', async () => {
		expect(await grab({})).toEqual({});
	});

	it('include a time recorded with the download, for a client that cannot watch it', async () => {
		indexers.torrent = { minimumSeedTime: 4320 };
		await grab({ seedTimeLimit: 95 });

		expect(testDb.db.select().from(downloadQueue).get()).toMatchObject({ seedTimeGoal: 4320 });
	});
});
