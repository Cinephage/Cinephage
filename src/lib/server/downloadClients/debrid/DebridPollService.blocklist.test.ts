/**
 * A transfer the debrid provider gives up on is blocklisted, as a download a
 * torrent or usenet client gives up on is. Real poll service, download monitor
 * and blocklist service on a test database; only the provider adapter and the
 * search for another release are stubbed.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestDb, destroyTestDb, clearTestDb } from '../../../../test/db-helper.js';
import * as schema from '#lib/server/db/schema.js';

const testDb = createTestDb();
const adapter = vi.hoisted(() => ({ inspect: vi.fn(), resolveFreshLink: vi.fn() }));
const clients = vi.hoisted(() => ({ select: vi.fn() }));
const searchOnAdd = vi.hoisted(() => ({
	searchForMovie: vi.fn(),
	searchBulkEpisodes: vi.fn()
}));

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	},
	get sqlite() {
		return testDb.sqlite;
	},
	initializeDatabase: vi.fn().mockResolvedValue(undefined)
}));

vi.mock('../DownloadClientManager', async (importOriginal) => ({
	...(await importOriginal<typeof import('../DownloadClientManager')>()),
	getDownloadClientManager: () => ({ getDebridClientForAcquisition: clients.select })
}));

vi.mock('#lib/server/library/searchOnAdd/index.js', () => ({ searchOnAdd }));

// The monitor's search after a failure covers no albums today. Should it learn
// to, no album search may start from here.
vi.mock('#lib/server/music/MusicAutoSearch.js', async (importOriginal) => ({
	...(await importOriginal<typeof import('#lib/server/music/MusicAutoSearch.js')>()),
	autoSearchAlbum: vi.fn().mockResolvedValue({ found: false, grabbed: false })
}));

const { DebridPollService } = await import('./DebridPollService.js');
const { getDownloadMonitor } = await import('../monitoring/DownloadMonitorService.js');
// Loaded on demand by the monitor; loaded here so its cost is not timed as a test's
await import('#lib/server/library/searchOnAdd/index.js');

const HASH = '0123456789abcdef0123456789abcdef01234567';
/** What every adapter gives as its reason. */
const REASON = 'Provider reported a terminal state.';
const MESSAGE = `Provider item is in a terminal state: ${REASON}`;

/** The monitor's search runs in the background. */
const researchDone = () =>
	(getDownloadMonitor() as unknown as { lastResearch: Promise<void> }).lastResearch;

async function poll(service = new DebridPollService()) {
	await service.tickOnce();
	await researchDone();
}

const terminalItem = {
	providerItemId: 'provider-1',
	readiness: 'terminal',
	terminalReason: REASON,
	files: []
};
const terminal = () => adapter.inspect.mockResolvedValue(terminalItem);

const entries = () => testDb.db.select().from(schema.blocklist).all();
const queueRow = () => testDb.db.select().from(schema.downloadQueue).get()!;

function addRow(values: Partial<typeof schema.downloadQueue.$inferInsert>) {
	testDb.db
		.insert(schema.downloadQueue)
		.values({
			id: 'q',
			downloadClientId: 'client-1',
			downloadId: 'provider-1',
			infoHash: HASH,
			title: 'Example.Release.1080p',
			protocol: 'debrid',
			status: 'downloading',
			isAutomatic: true,
			...values
		})
		.run();
}

function addAlbum(rootFolderId?: string) {
	testDb.db.insert(schema.mediaItems).values({ id: 'mi', kind: 'album', title: 'Glass' }).run();
	testDb.db.insert(schema.artists).values({ id: 'ar', name: 'Example Artist' }).run();
	testDb.db
		.insert(schema.albums)
		.values({ id: 'al', mediaItemId: 'mi', artistId: 'ar', title: 'Glass', rootFolderId })
		.run();
}

function addMovie(monitored = true, rootFolderId?: string) {
	testDb.db
		.insert(schema.movies)
		.values({ id: 'mo', tmdbId: 1, title: 'A Movie', path: 'A Movie', monitored, rootFolderId })
		.run();
}

function addShow() {
	testDb.db
		.insert(schema.series)
		.values({ id: 'se', tmdbId: 2, title: 'A Show', path: 'A Show', monitored: true })
		.run();
	testDb.db
		.insert(schema.seasons)
		.values({ id: 'sn', seriesId: 'se', seasonNumber: 1, monitored: true })
		.run();
	for (const [id, episodeNumber] of [
		['e1', 1],
		['e2', 2]
	] as const) {
		testDb.db
			.insert(schema.episodes)
			.values({
				id,
				seriesId: 'se',
				seasonId: 'sn',
				seasonNumber: 1,
				episodeNumber,
				monitored: true
			})
			.run();
	}
}

beforeEach(() => {
	clearTestDb(testDb);
	// Not among the tables clearTestDb() empties
	testDb.db.delete(schema.monitoringSettings).run();
	vi.clearAllMocks();
	clients.select.mockResolvedValue({ client: { id: 'client-1', name: 'Debrid' }, adapter });
	searchOnAdd.searchForMovie.mockResolvedValue({ success: true });
	searchOnAdd.searchBulkEpisodes.mockResolvedValue({ results: [], summary: { grabbed: 0 } });
	testDb.db
		.insert(schema.downloadClients)
		.values({
			id: 'client-1',
			name: 'Debrid',
			implementation: 'realdebrid',
			host: 'debrid.invalid',
			port: 443
		})
		.run();
});

afterAll(() => destroyTestDb(testDb));

describe('debrid transfer the provider gave up on', () => {
	it('blocklists the release of an album, with what is known about it', async () => {
		addAlbum();
		testDb.db
			.insert(schema.indexers)
			.values({ id: 'ix', name: 'Example Indexer', definitionId: 'x', baseUrl: 'http://x.invalid' })
			.run();
		addRow({ mediaItemId: 'mi', indexerId: 'ix', size: 1234, quality: { source: 'web' } });
		terminal();

		await poll();

		expect(queueRow()).toMatchObject({
			status: 'failed',
			errorMessage: MESSAGE
		});
		expect(entries()).toMatchObject([
			{
				title: 'Example.Release.1080p',
				infoHash: HASH,
				indexerId: 'ix',
				size: 1234,
				quality: { source: 'web' },
				protocol: 'debrid',
				albumId: 'al',
				movieId: null,
				seriesId: null,
				reason: 'download_failed',
				message: MESSAGE
			}
		]);
		expect(entries()[0].expiresAt).not.toBeNull();
	});

	it('blocklists the release of a film and then searches for another', async () => {
		addMovie();
		addRow({ movieId: 'mo' });
		terminal();
		let listedWhenSearching = 0;
		searchOnAdd.searchForMovie.mockImplementation(async () => {
			listedWhenSearching = entries().length;
			return { success: true };
		});

		await poll();

		expect(entries()).toMatchObject([
			{ movieId: 'mo', albumId: null, reason: 'download_failed', infoHash: HASH }
		]);
		expect(searchOnAdd.searchForMovie).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ movieId: 'mo' })
		);
		expect(listedWhenSearching).toBe(1);
	});

	it('blocklists the release of episodes and then searches for another', async () => {
		addShow();
		addRow({ seriesId: 'se', episodeIds: ['e1', 'e2'], seasonNumber: 1 });
		terminal();

		await poll();

		expect(entries()).toMatchObject([
			{
				seriesId: 'se',
				episodeIds: ['e1', 'e2'],
				movieId: null,
				albumId: null,
				reason: 'download_failed'
			}
		]);
		expect(searchOnAdd.searchBulkEpisodes).toHaveBeenCalledExactlyOnceWith(
			['e1', 'e2'],
			undefined,
			expect.objectContaining({ searchSource: 'automatic' })
		);
	});

	it('blocklists a release picked by hand without searching for another', async () => {
		addMovie();
		addRow({ movieId: 'mo', isAutomatic: false });
		terminal();

		await poll();

		expect(entries()).toHaveLength(1);
		expect(searchOnAdd.searchForMovie).not.toHaveBeenCalled();
	});

	const setBlocklistHours = (value: string) =>
		testDb.db
			.insert(schema.monitoringSettings)
			.values({ key: 'stalled_download_blocklist_hours', value })
			.run();

	it('lets the entry expire after the hours of the blocklist setting', async () => {
		setBlocklistHours('5');
		addMovie();
		addRow({ movieId: 'mo' });
		terminal();
		const before = Date.now();

		await poll();

		const fiveHours = 5 * 60 * 60 * 1000;
		const expiresAt = Date.parse(entries()[0].expiresAt!);
		expect(expiresAt).toBeGreaterThanOrEqual(before + fiveHours);
		expect(expiresAt).toBeLessThanOrEqual(Date.now() + fiveHours);
	});

	it('keeps the entry for good when the blocklist setting is zero', async () => {
		setBlocklistHours('0');
		addMovie();
		addRow({ movieId: 'mo' });
		terminal();

		await poll();

		expect(entries()).toMatchObject([{ expiresAt: null }]);
	});

	it('blocklists the release of an unmonitored film without searching for another', async () => {
		addMovie(false);
		addRow({ movieId: 'mo' });
		terminal();

		await poll();

		expect(entries()).toHaveLength(1);
		expect(searchOnAdd.searchForMovie).not.toHaveBeenCalled();
	});

	it('does nothing more for a row removed while the provider was asked', async () => {
		addMovie();
		addRow({ movieId: 'mo' });
		adapter.inspect.mockImplementation(async () => {
			testDb.db.delete(schema.downloadQueue).run();
			return terminalItem;
		});

		await poll();

		expect(entries()).toEqual([]);
		expect(searchOnAdd.searchForMovie).not.toHaveBeenCalled();
	});

	it('blocklists by title when the row has no info hash', async () => {
		addMovie();
		addRow({ movieId: 'mo', infoHash: null });
		terminal();

		await poll();

		expect(entries()).toMatchObject([{ title: 'Example.Release.1080p', infoHash: null }]);
	});

	it('writes nothing for a row with neither a title nor an info hash', async () => {
		addMovie();
		addRow({ movieId: 'mo', infoHash: null, title: '' });
		terminal();

		await poll();

		expect(queueRow().status).toBe('failed');
		expect(entries()).toEqual([]);
		expect(searchOnAdd.searchForMovie).not.toHaveBeenCalled();
	});

	it('does not search again when the entry cannot be written', async () => {
		addMovie();
		addRow({ movieId: 'mo' });
		terminal();
		// Whatever makes the write fail, so the database itself refuses it
		testDb.sqlite.exec(
			`CREATE TRIGGER refuse_blocklist BEFORE INSERT ON blocklist
			BEGIN SELECT RAISE(ABORT, 'write refused'); END`
		);

		try {
			await poll();
		} finally {
			testDb.sqlite.exec('DROP TRIGGER refuse_blocklist');
		}

		expect(queueRow().status).toBe('failed');
		expect(entries()).toEqual([]);
		expect(searchOnAdd.searchForMovie).not.toHaveBeenCalled();
	});

	it('keeps one entry and one search when the failed row is seen again', async () => {
		addMovie();
		addRow({ movieId: 'mo' });
		terminal();
		const service = new DebridPollService();

		await poll(service);
		await poll(service);
		// A restart goes through the failed rows again
		await poll(new DebridPollService());

		expect(entries()).toHaveLength(1);
		expect(searchOnAdd.searchForMovie).toHaveBeenCalledTimes(1);
	});

	it('does not put back an entry the user removed, on the next start', async () => {
		addMovie();
		addRow({ movieId: 'mo' });
		terminal();
		await poll();
		testDb.db.delete(schema.blocklist).run();

		await poll(new DebridPollService());

		expect(entries()).toEqual([]);
	});
});

describe('debrid failure or wait that is not the fault of the release (controls)', () => {
	const expectNothingListed = () => {
		expect(entries()).toEqual([]);
		expect(searchOnAdd.searchForMovie).not.toHaveBeenCalled();
	};

	it('does not blocklist an item that is missing at the provider', async () => {
		addMovie();
		addRow({ movieId: 'mo' });
		adapter.inspect.mockRejectedValue(new Error('Item not found'));

		await poll();

		expect(queueRow().errorMessage).toContain('Provider item is missing');
		expect(queueRow().status).toBe('failed');
		expectNothingListed();
	});

	it('does not blocklist when the film has no root folder', async () => {
		addMovie();
		addRow({ movieId: 'mo' });
		adapter.inspect.mockResolvedValue({
			providerItemId: 'provider-1',
			readiness: 'ready',
			files: []
		});

		await poll();

		expect(queueRow()).toMatchObject({
			status: 'failed',
			errorMessage: 'Queue item has no resolvable media context'
		});
		expectNothingListed();
	});

	it('does not blocklist when the files of a finished item cannot be mapped', async () => {
		testDb.db
			.insert(schema.rootFolders)
			.values({ id: 'rf', name: 'Movies', path: '/nowhere', mediaType: 'movie' })
			.run();
		addMovie(true, 'rf');
		addRow({ movieId: 'mo' });
		adapter.inspect.mockResolvedValue({
			providerItemId: 'provider-1',
			readiness: 'ready',
			files: []
		});

		await poll();

		expect(queueRow().status).toBe('failed');
		expect(queueRow().errorMessage).toContain('Provider file mapping failed');
		expectNothingListed();
	});

	it('does not blocklist when a finished album item has no audio files', async () => {
		testDb.db
			.insert(schema.rootFolders)
			.values({ id: 'rf', name: 'Music', path: '/nowhere', mediaType: 'music' })
			.run();
		addAlbum('rf');
		addRow({ mediaItemId: 'mi' });
		adapter.inspect.mockResolvedValue({
			providerItemId: 'provider-1',
			readiness: 'ready',
			files: []
		});

		await poll();

		expect(queueRow()).toMatchObject({
			status: 'failed',
			errorMessage: 'Provider item has no audio files'
		});
		expectNothingListed();
	});

	it.each([
		['pending', 'downloading'],
		['awaiting_selection', 'downloading']
	])('does not blocklist a %s item', async (readiness, status) => {
		addMovie();
		addRow({ movieId: 'mo' });
		adapter.inspect.mockResolvedValue({ providerItemId: 'provider-1', readiness, files: [] });

		await poll();

		expect(queueRow().status).toBe(status);
		expectNothingListed();
	});

	it('does not blocklist a ready item whose download fails and is retried', async () => {
		testDb.db
			.insert(schema.rootFolders)
			.values({ id: 'rf', name: 'Music', path: '/nowhere', mediaType: 'music' })
			.run();
		addAlbum('rf');
		addRow({ mediaItemId: 'mi' });
		adapter.inspect.mockResolvedValue({
			providerItemId: 'provider-1',
			readiness: 'ready',
			files: [{ providerFileId: '1', name: 'a.flac', path: 'a.flac', sizeBytes: 100_000 }]
		});
		adapter.resolveFreshLink.mockRejectedValue(new Error('link expired'));

		await poll();

		expect(queueRow().errorMessage).toContain('Materialization failed');
		expectNothingListed();
	});

	it('does not blocklist when the provider cannot be asked', async () => {
		addMovie();
		addRow({ movieId: 'mo' });
		adapter.inspect.mockRejectedValue(new Error('rate limited'));

		await poll();

		expect(queueRow().status).toBe('downloading');
		expectNothingListed();
	});

	it('does not blocklist while the debrid client is unavailable', async () => {
		addMovie();
		addRow({ movieId: 'mo' });
		clients.select.mockResolvedValue(undefined);

		await poll();

		expect(queueRow().status).toBe('downloading');
		expectNothingListed();
	});
});
