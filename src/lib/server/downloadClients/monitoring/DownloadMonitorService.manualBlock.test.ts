/**
 * A release a person blocked stays blocked when a download of it fails: the
 * monitor writes its own entry for the failure and must leave theirs in place.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { createTestDb, destroyTestDb, clearTestDb } from '../../../../test/db-helper.js';
import * as schema from '#lib/server/db/schema.js';
import type { DownloadInfo } from '../core/interfaces.js';

const testDb = createTestDb();
const HOUR = 60 * 60 * 1000;

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	},
	get sqlite() {
		return testDb.sqlite;
	},
	initializeDatabase: vi.fn().mockResolvedValue(undefined)
}));

const client = vi.hoisted(() => ({
	config: {} as Record<string, unknown>,
	downloads: [] as unknown[],
	removeDownload: vi.fn()
}));

vi.mock('../DownloadClientManager', () => {
	const instance = {
		getDownloads: async () => client.downloads,
		getDownload: async (id: string) =>
			(client.downloads as { hash: string }[]).find((d) => d.hash === id) ?? null,
		removeDownload: client.removeDownload
	};
	return {
		getDownloadClientManager: () => ({
			getEnabledClients: async () => [{ client: client.config, instance }],
			getClientInstance: async () => instance
		})
	};
});

vi.mock('#lib/server/library/searchOnAdd/index.js', () => ({
	searchOnAdd: {
		searchForMovie: vi.fn().mockResolvedValue({ success: true }),
		searchBulkEpisodes: vi.fn().mockResolvedValue({ results: [], summary: { grabbed: 0 } })
	}
}));

const { getDownloadMonitor } = await import('./DownloadMonitorService.js');
const { blocklistService } = await import('#lib/server/blocklist/BlocklistService.js');
const settingsRoute = await import('../../../../routes/api/settings/blocklist/+server.js');
const { ActivityService } = await import('#lib/server/activity/ActivityService.js');
const historyRoute = await import('../../../../routes/api/queue/history/[id]/blocklist/+server.js');

type Kind = 'film' | 'episode' | 'album';
type Protocol = 'usenet' | 'torrent';

const TITLE = 'Example.Release.1080p';
const HASH = '0123456789abcdef0123456789abcdef01234567';

const OWNER = {
	film: { movieId: 'mo' },
	episode: { seriesId: 'se' },
	album: { albumId: 'al' }
} as const;
const QUEUE_TARGET = {
	film: { movieId: 'mo' },
	episode: { seriesId: 'se', episodeIds: ['e1'], seasonNumber: 1 },
	album: { mediaItemId: 'mi' }
};

/** The private members a poll goes through; poll() itself also sets timers. */
const monitor = () =>
	getDownloadMonitor() as unknown as {
		pollClients(): Promise<void>;
		cleanupOrphanedDownloads(dryRun?: boolean): Promise<unknown>;
		lastResearch: Promise<void>;
		deadTorrentSettingsCache: unknown;
	};

async function poll() {
	await monitor().pollClients();
	await monitor().lastResearch;
}

function setClient(protocol: Protocol) {
	client.config = {
		id: 'client-1',
		name: 'Client',
		implementation: protocol === 'torrent' ? 'qbittorrent' : 'sabnzbd',
		enabled: true,
		removeAfterImport: false
	};
}

function clientSays(protocol: Protocol, status: DownloadInfo['status']) {
	const hash = protocol === 'torrent' ? HASH : 'nzo_example_1';
	client.downloads = [
		{
			id: hash,
			hash,
			name: TITLE,
			status,
			progress: status === 'stalled' ? 0 : 0.2,
			size: 1234,
			downloadSpeed: 0,
			uploadSpeed: 0,
			savePath: '/nowhere',
			contentPath: `/nowhere/${TITLE}`,
			canMoveFiles: false,
			canBeRemoved: false,
			errorMessage: status === 'error' ? 'Example failure of the client' : undefined
		} satisfies DownloadInfo
	];
}

/** A grab as the handlers record it, followed by one poll that sees it running. */
async function startTransfer(kind: Kind, protocol: Protocol) {
	setClient(protocol);
	await getDownloadMonitor().addToQueue({
		downloadClientId: 'client-1',
		downloadId: protocol === 'torrent' ? HASH : 'nzo_example_1',
		infoHash: protocol === 'torrent' ? HASH : undefined,
		title: TITLE,
		indexerId: 'ix-a',
		protocol,
		size: 1234,
		isAutomatic: false,
		...QUEUE_TARGET[kind]
	});
	clientSays(protocol, 'downloading');
	await poll();
}

/** What the "Block release" dialog posts; "Permanent" unless a duration is given. */
async function personBlocks(kind: Kind, protocol: Protocol, expiresInHours: number | null = null) {
	const response = await settingsRoute.POST({
		request: new Request('http://app.invalid/api/settings/blocklist', {
			method: 'POST',
			body: JSON.stringify({
				title: TITLE,
				infoHash: protocol === 'torrent' ? HASH : undefined,
				indexerId: 'ix-a',
				protocol,
				reason: 'manual',
				expiresInHours,
				...OWNER[kind]
			})
		})
	} as unknown as Parameters<typeof settingsRoute.POST>[0]);
	expect(response.status).toBe(200);
}

const queueRow = () => testDb.db.select().from(schema.downloadQueue).get()!;
const entries = () => testDb.db.select().from(schema.blocklist).all();

/** The person's entry is untouched, the failure has its own, and theirs still blocks. */
async function expectBothEntries(kind: Kind) {
	expect(entries().map((e) => [e.reason, e.expiresAt === null])).toEqual(
		expect.arrayContaining([
			['manual', true],
			['download_failed', false]
		])
	);
	expect(entries()).toHaveLength(2);

	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(new Date(Date.now() + 73 * HOUR));
	const { blocked } = await blocklistService.isBlocklisted(
		{ title: TITLE, indexerId: 'ix-a' },
		OWNER[kind]
	);
	expect(blocked).toBe(true);
}

beforeEach(() => {
	clearTestDb(testDb);
	// Not among the tables clearTestDb() empties
	testDb.db.delete(schema.downloadHistory).run();
	testDb.db.delete(schema.stalledOrphanTracking).run();
	testDb.db.delete(schema.indexers).run();
	vi.clearAllMocks();
	monitor().deadTorrentSettingsCache = null;
	client.downloads = [];
	client.removeDownload.mockResolvedValue(undefined);
	vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('no network in this test')));

	testDb.db
		.insert(schema.indexers)
		.values({
			id: 'ix-a',
			name: 'Example Indexer',
			definitionId: 'example',
			baseUrl: 'http://indexer.invalid'
		})
		.run();
	testDb.db
		.insert(schema.downloadClients)
		.values({
			id: 'client-1',
			name: 'Client',
			implementation: 'qbittorrent',
			host: 'client.invalid',
			port: 1
		})
		.run();
	testDb.db
		.insert(schema.movies)
		.values({ id: 'mo', tmdbId: 1, title: 'A Film', path: 'A Film' })
		.run();
	testDb.db
		.insert(schema.series)
		.values({ id: 'se', tmdbId: 2, title: 'A Show', path: 'A Show' })
		.run();
	testDb.db.insert(schema.seasons).values({ id: 'sn', seriesId: 'se', seasonNumber: 1 }).run();
	testDb.db
		.insert(schema.episodes)
		.values({ id: 'e1', seriesId: 'se', seasonId: 'sn', seasonNumber: 1, episodeNumber: 1 })
		.run();
	testDb.db.insert(schema.mediaItems).values({ id: 'mi', kind: 'album', title: 'Glass' }).run();
	testDb.db.insert(schema.artists).values({ id: 'ar', name: 'Example Artist' }).run();
	testDb.db
		.insert(schema.albums)
		.values({ id: 'al', mediaItemId: 'mi', artistId: 'ar', title: 'Glass' })
		.run();
});

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

afterAll(() => destroyTestDb(testDb));

describe('a permanent block a person placed while the release downloads', () => {
	it.each<[Kind, Protocol]>([
		['film', 'usenet'],
		['film', 'torrent'],
		['episode', 'usenet'],
		['episode', 'torrent'],
		['album', 'usenet'],
		['album', 'torrent']
	])('stays when the client reports the %s download (%s) as failed', async (kind, protocol) => {
		await startTransfer(kind, protocol);
		await personBlocks(kind, protocol);

		clientSays(protocol, 'error');
		await poll();

		expect(queueRow().status).toBe('failed');
		await expectBothEntries(kind);
	});

	it('stays when it was placed from the history and the job then fails again', async () => {
		await startTransfer('film', 'usenet');
		clientSays('usenet', 'error');
		await poll();
		const record = testDb.db.select().from(schema.downloadHistory).get()!;
		const response = await historyRoute.POST({
			params: { id: record.id },
			locals: { user: { id: 'u', role: 'admin' } }
		} as unknown as Parameters<typeof historyRoute.POST>[0]);
		expect(response.status).toBe(200);

		clientSays('usenet', 'downloading');
		await poll();
		expect(queueRow().status).toBe('downloading');
		clientSays('usenet', 'error');
		await poll();

		await expectBothEntries('film');
	});

	it('stays when the stalled timeout removes the torrent', async () => {
		await startTransfer('film', 'torrent');
		await personBlocks('film', 'torrent');
		clientSays('torrent', 'stalled');
		await poll();
		testDb.db
			.update(schema.downloadQueue)
			.set({ progress: '0', stalledSince: new Date(Date.now() - 30 * 24 * HOUR).toISOString() })
			.where(eq(schema.downloadQueue.title, TITLE))
			.run();

		await poll();

		expect(queueRow().status).toBe('failed');
		await expectBothEntries('film');
	});

	it('stays when the orphan clean-up removes a torrent without a queue row', async () => {
		setClient('torrent');
		await personBlocks('film', 'torrent');
		clientSays('torrent', 'stalled');
		testDb.db
			.insert(schema.stalledOrphanTracking)
			.values({
				downloadClientId: 'client-1',
				infoHash: HASH,
				firstStalledAt: new Date(Date.now() - 30 * 24 * HOUR).toISOString()
			})
			.run();

		await monitor().cleanupOrphanedDownloads(false);

		expect(client.removeDownload).toHaveBeenCalledTimes(1);
		await expectBothEntries('film');
	});
});

describe('the history row of a release a person blocked', () => {
	async function rowSaysBlocklisted() {
		const { activities } = await ActivityService.getInstance().getActivities(
			{},
			{ field: 'time', direction: 'desc' },
			{ limit: 10, offset: 0 },
			'history'
		);
		expect(activities).toHaveLength(1);
		return activities[0].isBlocklisted;
	}

	it.each([
		['for good', null],
		['for a week', 168]
	])('reads blocklisted while their block %s runs', async (_, hours) => {
		await startTransfer('film', 'usenet');
		await personBlocks('film', 'usenet', hours);
		clientSays('usenet', 'error');
		await poll();
		expect(entries()).toHaveLength(2);
		expect(await rowSaysBlocklisted()).toBe(true);

		// The entry of the failed download has run out
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(new Date(Date.now() + 73 * HOUR));

		expect(await rowSaysBlocklisted()).toBe(true);
	});
});
