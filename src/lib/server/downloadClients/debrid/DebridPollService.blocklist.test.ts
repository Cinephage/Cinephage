/**
 * A transfer the debrid provider gives up on because of the release is
 * blocklisted, as a download a torrent or usenet client gives up on is. Real
 * poll service, download monitor and blocklist service on a test database; the
 * provider and the search for another release are stubbed.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestDb, destroyTestDb, clearTestDb } from '../../../../test/db-helper.js';
import * as schema from '#lib/server/db/schema.js';
import { isImportFailedActivity } from '#lib/types/activity.js';

const testDb = createTestDb();
const adapter = vi.hoisted(() => ({
	provider: 'realdebrid',
	inspect: vi.fn(),
	resolveFreshLink: vi.fn()
}));
const clients = vi.hoisted(() => ({ select: vi.fn() }));
const searchOnAdd = vi.hoisted(() => ({
	searchForMovie: vi.fn(),
	searchBulkEpisodes: vi.fn()
}));
const logged = vi.hoisted(() => {
	const log = {
		trace: vi.fn(),
		debug: vi.fn(),
		info: vi.fn(),
		warn: vi.fn(),
		error: vi.fn(),
		fatal: vi.fn(),
		child: () => log
	};
	return log;
});

vi.mock('#lib/logging/index.js', async (importOriginal) => ({
	...(await importOriginal<typeof import('#lib/logging/index.js')>()),
	logger: logged,
	createChildLogger: () => logged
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
const { unhandledRejectionsDuring } = await import('../../../../test/unhandled-rejections.js');
const { createDebridAdapter } = await import('./debrid-adapter.js');
const { blocklistService } = await import('#lib/server/blocklist/BlocklistService.js');
const { getDownloadMonitor } = await import('../monitoring/DownloadMonitorService.js');
// Loaded on demand by the monitor; loaded here so its cost is not timed as a test's
await import('#lib/server/library/searchOnAdd/index.js');

const HASH = '0123456789abcdef0123456789abcdef01234567';
/** What every adapter gives as its reason. */
const REASON = 'Provider reported a terminal state.';
const inState = (detail: string) => `Provider item is in a terminal state: ${detail}`;
const MESSAGE = inState('dead');

/** The monitor's search runs in the background. */
const researchDone = () =>
	(getDownloadMonitor() as unknown as { lastResearch: Promise<void> }).lastResearch;

async function poll(service = new DebridPollService()) {
	await service.tickOnce();
	await researchDone();
}

const terminalItem = {
	providerItemId: 'provider-1',
	providerState: 'dead',
	readiness: 'terminal',
	terminalReason: REASON,
	releaseFault: true,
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

/** The provider's HTTP answer to the status request; nothing leaves the test. */
const ANSWERS = {
	realdebrid: (status: string | number) => ({ id: 'provider-1', status, files: [], links: [] }),
	alldebrid: (statusCode: string | number, status?: string) => ({
		status: 'success',
		data: { magnets: [{ id: 'provider-1', filename: 'Example', statusCode, status }] }
	}),
	premiumize: (status: string | number) => ({
		status: 'success',
		transfers: [{ id: 'provider-1', status }]
	}),
	debridlink: (error: string | number, errorString?: string) => ({
		success: true,
		value: [{ id: 'provider-1', error, errorString, files: [] }]
	})
};

/** Polls a film's transfer that the real adapter finds in this state. */
async function pollProvider(provider: keyof typeof ANSWERS, state: string | number, text?: string) {
	addMovie();
	addRow({ movieId: 'mo' });
	const body = JSON.stringify(ANSWERS[provider](state, text));
	vi.stubGlobal(
		'fetch',
		vi.fn(async () => new Response(body))
	);
	clients.select.mockResolvedValue({
		client: { id: 'client-1', name: 'Debrid' },
		adapter: createDebridAdapter(provider, {
			storedClientId: 'client-1',
			tokenLoader: async () => 'token'
		})
	});

	await poll();

	expect(queueRow().status).toBe('failed');
}

const setBlocklistHours = (value: string) =>
	testDb.db
		.insert(schema.monitoringSettings)
		.values({ key: 'stalled_download_blocklist_hours', value })
		.run();

beforeEach(() => {
	clearTestDb(testDb);
	// Not among the tables clearTestDb() empties
	testDb.db.delete(schema.monitoringSettings).run();
	vi.clearAllMocks();
	adapter.provider = 'realdebrid';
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

afterEach(() => vi.unstubAllGlobals());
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

describe('cause of a terminal state, read by the real adapters', () => {
	it.each([
		['realdebrid', 'magnet_error', undefined],
		['realdebrid', 'virus', undefined],
		['realdebrid', 'dead', undefined],
		['alldebrid', 7, 'Not downloaded in 20 min.'],
		['alldebrid', 10, 'Download took more than 72h.'],
		['alldebrid', 15, 'File not available - no peer'],
		['alldebrid', 15, undefined]
	] as const)('blocklists a release that %s blames: %s %s', async (provider, state, text) => {
		await pollProvider(provider, state, text);

		expect(entries()).toMatchObject([{ movieId: 'mo', reason: 'download_failed' }]);
		expect(searchOnAdd.searchForMovie).toHaveBeenCalledTimes(1);
	});

	it.each([
		['realdebrid', 'error', undefined],
		['alldebrid', 5, 'Upload fail.'],
		['alldebrid', 6, 'Internal error on unpacking.'],
		['alldebrid', 8, 'File too big.'],
		['alldebrid', 9, 'Internal error.'],
		['alldebrid', 11, 'Deleted on the hoster website'],
		['alldebrid', 12, 'Proccessing failed'],
		['alldebrid', 13, 'Proccessing failed'],
		['alldebrid', 14, 'Error while contacting tracker'],
		// Not a documented code
		['alldebrid', 16, 'Example state'],
		['alldebrid', 99, 'Example state'],
		['premiumize', 'error', undefined],
		['debridlink', 3, 'Example error']
	] as const)('only fails the item when %s reports: %s %s', async (provider, state, text) => {
		await pollProvider(provider, state, text);

		expect(entries()).toEqual([]);
		expect(searchOnAdd.searchForMovie).not.toHaveBeenCalled();
	});
});

describe('entry that is there before the provider gives up', () => {
	const RELEASE = { title: 'Example.Release.1080p', infoHash: HASH };
	const HOUR = 60 * 60_000;

	/** The transfer fails after `during` ran, as if that happened meanwhile. */
	async function pollWhile(during: () => void) {
		adapter.inspect.mockImplementation(async () => {
			during();
			return terminalItem;
		});
		await poll();
		expect(queueRow().status).toBe('failed');
	}

	it.each([
		['film', { movieId: 'mo' }, { movieId: 'mo' }],
		['series', { seriesId: 'se', episodeIds: ['e1'], seasonNumber: 1 }, { seriesId: 'se' }],
		['album', { mediaItemId: 'mi' }, { albumId: 'al' }]
	])('keeps the permanent entry a person made for the %s', async (_kind, row, owner) => {
		addMovie();
		addShow();
		addAlbum();
		addRow(row);
		let made: ReturnType<typeof entries> = [];

		await pollWhile(() => {
			blocklistService.addToBlocklist(RELEASE, { ...owner, reason: 'manual', message: 'By hand' });
			made = entries();
		});

		expect(made).toMatchObject([{ reason: 'manual', message: 'By hand', expiresAt: null }]);
		expect(entries()).toEqual(made);
	});

	it.each(['manual', 'import_failed', 'bad_release'] as const)(
		'keeps a %s entry that ends sooner and searches for another release',
		async (reason) => {
			addMovie();
			addRow({ movieId: 'mo' });
			blocklistService.addToBlocklist(RELEASE, {
				movieId: 'mo',
				reason,
				expiresInHours: 1
			});
			const made = entries();

			await pollWhile(() => {});

			expect(entries()).toEqual(made);
			expect(searchOnAdd.searchForMovie).toHaveBeenCalledTimes(1);
		}
	);

	it('finds the entry a person made among many newer ones', async () => {
		addMovie();
		addRow({ movieId: 'mo' });
		testDb.db
			.insert(schema.blocklist)
			.values([
				...Array.from({ length: 120 }, (_, i) => ({
					title: `Example.Other.${i}`,
					movieId: 'mo',
					reason: 'manual'
				})),
				{ ...RELEASE, movieId: 'mo', reason: 'manual', createdAt: '2020-01-01T00:00:00.000Z' }
			])
			.run();

		await pollWhile(() => {});

		expect(entries().filter((entry) => entry.infoHash === HASH)).toMatchObject([
			{ reason: 'manual', expiresAt: null }
		]);
	});

	function addIndexers() {
		testDb.db
			.insert(schema.indexers)
			.values(
				['i1', 'i2'].map((id) => ({
					id,
					name: `Example Indexer ${id}`,
					definitionId: 'x',
					baseUrl: 'http://x.invalid'
				}))
			)
			.onConflictDoNothing()
			.run();
	}

	it.each([
		['the same indexer', 'i1', 'i1'],
		['every indexer', 'i1', undefined],
		['an indexer the row does not name', null, 'i2']
	])(
		'without a hash, keeps the entry a person made for %s',
		async (_what, rowIndexer, indexerId) => {
			addMovie();
			addIndexers();
			addRow({ movieId: 'mo', infoHash: null, indexerId: rowIndexer });
			blocklistService.addToBlocklist(
				{ title: RELEASE.title, indexerId },
				{ movieId: 'mo', reason: 'manual' }
			);
			const made = entries();

			await pollWhile(() => {});

			expect(entries()).toEqual(made);
		}
	);

	it('keeps an earlier automatic entry that was made permanent', async () => {
		addMovie();
		addRow({ movieId: 'mo' });
		const id = blocklistService.addToBlocklist(RELEASE, {
			movieId: 'mo',
			reason: 'download_failed',
			expiresInHours: 72
		});
		await blocklistService.updateExpiry(id, null);
		const made = entries();

		await pollWhile(() => {});

		expect(entries()).toEqual(made);
	});

	it.each([
		['keeps', 'ends later', 100, 100],
		['renews', 'ends sooner', 1, 72]
	])(
		'%s the entry of an earlier failed download that %s than a new one',
		async (_verb, _when, hours, expected) => {
			addMovie();
			addRow({ movieId: 'mo' });
			blocklistService.addToBlocklist(RELEASE, {
				movieId: 'mo',
				reason: 'download_failed',
				expiresInHours: hours
			});

			await pollWhile(() => {});

			expect(entries()).toHaveLength(1);
			const hoursLeft = (Date.parse(entries()[0].expiresAt!) - Date.now()) / HOUR;
			expect(hoursLeft).toBeGreaterThan(expected - 0.1);
			expect(hoursLeft).toBeLessThanOrEqual(expected);
		}
	);

	/** An entry from an earlier failed download that ends before a new one would. */
	const earlierFailure = (id: string, values: Partial<typeof schema.blocklist.$inferInsert>) =>
		testDb.db
			.insert(schema.blocklist)
			.values({
				...RELEASE,
				id,
				sourceTitle: RELEASE.title,
				movieId: 'mo',
				reason: 'download_failed',
				message: 'Earlier failure',
				expiresAt: new Date(Date.now() + 40 * HOUR).toISOString(),
				...values
			})
			.run();

	const hoursLeft = (entry: { expiresAt: string | null }) =>
		(Date.parse(entry.expiresAt!) - Date.now()) / HOUR;

	it.each([
		['another indexer', 'i2'],
		['every indexer', null]
	])(
		'moves only the end of an earlier failed download blocklisted for %s',
		async (_what, indexerId) => {
			addMovie();
			addIndexers();
			addRow({ movieId: 'mo', indexerId: 'i1' });
			earlierFailure('old', { indexerId });

			await pollWhile(() => {});

			expect(entries()).toMatchObject([{ id: 'old', indexerId, message: 'Earlier failure' }]);
			expect(entries()).toHaveLength(1);
			expect(hoursLeft(entries()[0])).toBeGreaterThan(71.9);
			await expect(
				blocklistService.isBlocklisted({ ...RELEASE, indexerId: 'i2' }, { movieId: 'mo' })
			).resolves.toMatchObject({ blocked: true });
		}
	);

	it('keeps an earlier failed download when the indexer of the row was deleted', async () => {
		addMovie();
		addIndexers();
		addRow({ movieId: 'mo', indexerId: 'i1' });
		earlierFailure('old', { indexerId: 'i1' });

		await pollWhile(() => testDb.db.delete(schema.indexers).run());

		expect(entries()).toMatchObject([{ id: 'old', indexerId: null }]);
		expect(hoursLeft(entries()[0])).toBeGreaterThan(71.9);
		expect(searchOnAdd.searchForMovie).toHaveBeenCalledTimes(1);
	});

	it('moves the end of every earlier failed download of the release', async () => {
		addMovie();
		addIndexers();
		addRow({ movieId: 'mo' });
		earlierFailure('old-1', { indexerId: 'i1' });
		earlierFailure('old-2', { indexerId: 'i2' });

		await pollWhile(() => {});

		expect(entries()).toHaveLength(2);
		for (const entry of entries()) expect(hoursLeft(entry)).toBeGreaterThan(71.9);
	});

	it('only fails the item and logs a warning when an end cannot be moved', async () => {
		addMovie();
		addIndexers();
		addRow({ movieId: 'mo' });
		earlierFailure('old-1', { indexerId: 'i1' });
		earlierFailure('old-2', { indexerId: 'i2' });
		const made = entries();
		// A plain function: a vitest spy would handle a rejection nobody awaits
		blocklistService.updateExpiry = async () => {
			throw new Error('database is locked');
		};

		try {
			await expect(unhandledRejectionsDuring(() => pollWhile(() => {}))).resolves.toEqual([]);
		} finally {
			Reflect.deleteProperty(blocklistService, 'updateExpiry');
		}

		expect(entries()).toEqual(made);
		expect(logged.warn).toHaveBeenCalledWith(
			expect.objectContaining({ error: 'database is locked' }),
			expect.any(String)
		);
		expect(searchOnAdd.searchForMovie).not.toHaveBeenCalled();
	});

	it('leaves an earlier failed download as it is next to an entry a person made', async () => {
		addMovie();
		addIndexers();
		addRow({ movieId: 'mo' });
		earlierFailure('old', { indexerId: 'i1' });
		earlierFailure('hand', { indexerId: 'i2', reason: 'manual' });
		const made = entries();

		await pollWhile(() => {});

		expect(entries()).toEqual(made);
	});

	it('replaces an entry a person made once it has expired', async () => {
		addMovie();
		addRow({ movieId: 'mo' });
		testDb.db
			.insert(schema.blocklist)
			.values({
				...RELEASE,
				movieId: 'mo',
				reason: 'manual',
				expiresAt: new Date(Date.now() - HOUR).toISOString()
			})
			.run();

		await pollWhile(() => {});

		expect(entries()).toMatchObject([{ reason: 'download_failed', message: MESSAGE }]);
	});

	it('blocklists for good over the entry of an earlier failed download', async () => {
		setBlocklistHours('0');
		addMovie();
		addRow({ movieId: 'mo' });
		blocklistService.addToBlocklist(RELEASE, {
			movieId: 'mo',
			reason: 'download_failed',
			expiresInHours: 1000
		});

		await pollWhile(() => {});

		expect(entries()).toMatchObject([{ reason: 'download_failed', expiresAt: null }]);
	});

	const FILM = { movieId: 'mo' };
	it.each([
		['another film', FILM, FILM, { ...RELEASE, movieId: 'other' }],
		[
			'a film instead of the series',
			{ seriesId: 'se' },
			{ seriesId: 'se' },
			{ ...RELEASE, ...FILM }
		],
		[
			'a film instead of the album',
			{ mediaItemId: 'mi' },
			{ albumId: 'al' },
			{ ...RELEASE, ...FILM }
		],
		['another release', FILM, FILM, { ...RELEASE, ...FILM, title: 'Example.Other.1080p' }],
		[
			'the same name with another hash',
			FILM,
			FILM,
			{ ...RELEASE, ...FILM, infoHash: 'f'.repeat(40) }
		]
	])('blocklists next to an entry a person made for %s', async (_what, row, owner, entry) => {
		addMovie();
		addShow();
		addAlbum();
		testDb.db
			.insert(schema.movies)
			.values({ id: 'other', tmdbId: 9, title: 'Other Movie', path: 'Other Movie' })
			.run();
		addRow(row);
		testDb.db
			.insert(schema.blocklist)
			.values({ ...entry, reason: 'manual' })
			.run();

		await pollWhile(() => {});

		expect(entries()).toMatchObject([
			{ ...entry, reason: 'manual' },
			{ ...RELEASE, ...owner, reason: 'download_failed' }
		]);
	});

	it('without a hash, blocklists next to an entry a person made for another indexer', async () => {
		addMovie();
		addIndexers();
		addRow({ movieId: 'mo', infoHash: null, indexerId: 'i1' });
		blocklistService.addToBlocklist(
			{ title: RELEASE.title, indexerId: 'i2' },
			{ movieId: 'mo', reason: 'manual' }
		);

		await pollWhile(() => {});

		expect(entries()).toMatchObject([
			{ indexerId: 'i2', reason: 'manual' },
			{ indexerId: 'i1', reason: 'download_failed' }
		]);
	});
});

describe('text of a debrid transfer the provider gave up on', () => {
	async function failWith(provider: string, providerState: string) {
		adapter.provider = provider;
		addMovie();
		addRow({ movieId: 'mo' });
		adapter.inspect.mockResolvedValue({ ...terminalItem, providerState });

		await poll();
	}

	it.each([
		['realdebrid', 'magnet_error'],
		['realdebrid', 'virus'],
		['premiumize', 'error']
	])('names the state %s reported: %s', async (provider, state) => {
		await failWith(provider, state);

		expect(queueRow().errorMessage).toBe(inState(state));
		expect(entries()).toMatchObject([{ message: inState(state) }]);
	});

	it.each([
		// Debrid-Link has no state names, even where its text looks like one
		['debridlink', 'No space left'],
		['debridlink', 'downloading'],
		['realdebrid', 'See https://debrid.invalid/f/abc123'],
		['realdebrid', '']
	])('keeps the general reason for %s reporting "%s"', async (provider, state) => {
		await failWith(provider, state);

		expect(queueRow().errorMessage).toBe(inState(REASON));
		expect(entries()).toMatchObject([{ message: inState(REASON) }]);
	});

	// The error texts of AllDebrid's API documentation, spelled as they are there
	it.each([
		[5, 'Upload fail.'],
		[6, 'Internal error on unpacking.'],
		[7, 'Not downloaded in 20 min.'],
		[8, 'File too big.'],
		[9, 'Internal error.'],
		[10, 'Download took more than 72h.'],
		[11, 'Deleted on the hoster website'],
		[12, 'Proccessing failed'],
		[13, 'Proccessing failed'],
		[14, 'Error while contacting tracker'],
		[15, 'File not available - no peer'],
		[16, 'x'.repeat(50)],
		// A letter or a digit anywhere is enough
		[15, '404'],
		[15, '- no peer']
	])('names the code and the text of AllDebrid: %s %s', async (code, text) => {
		await pollProvider('alldebrid', code, text);

		const statusReason = queueRow().errorMessage ?? undefined;
		expect(statusReason).toBe(inState(`${code} (${text})`));
		// Nor may the activity page take it for a failed import
		expect(isImportFailedActivity({ status: 'failed', completedAt: null, statusReason })).toBe(
			false
		);
	});

	it.each([
		undefined,
		'15',
		'',
		// Without a letter or a digit there is nothing to read
		' ',
		'-',
		'.',
		'_',
		'See https://debrid.invalid/f/abc123',
		'debrid.invalid',
		'Example.Release.1080p.mkv',
		'Example-Release-1080p.mkv',
		'/downloads/Example Release',
		'downloads\\Example Release',
		'../Example',
		'x'.repeat(51),
		'error:virus',
		'Upload fail..',
		'Upload\tfail',
		'Upload\nfail',
		'Upload fail.\n',
		'Upload fail\nSee https://debrid.invalid/f/abc123'
	])('names only the code of AllDebrid when its text is "%s"', async (text) => {
		await pollProvider('alldebrid', 15, text);

		expect(queueRow().errorMessage).toBe(inState('15'));
		expect(entries()).toMatchObject([{ message: inState('15') }]);
	});

	it('says unknown when there is neither a fitting state nor a reason', async () => {
		addMovie();
		addRow({ movieId: 'mo' });
		adapter.inspect.mockResolvedValue({
			...terminalItem,
			providerState: '',
			terminalReason: undefined
		});

		await poll();

		expect(queueRow().errorMessage).toBe(inState('unknown'));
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

		expect(queueRow().errorMessage).toBe('Provider item is missing: Item not found');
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
		['pending', 'downloading', 'Provider item is downloading'],
		['awaiting_selection', 'downloading', 'Provider item awaiting selection']
	])('does not blocklist a %s item', async (readiness, status, text) => {
		addMovie();
		addRow({ movieId: 'mo' });
		adapter.inspect.mockResolvedValue({ providerItemId: 'provider-1', readiness, files: [] });

		await poll();

		expect(queueRow()).toMatchObject({ status, errorMessage: text });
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

		expect(queueRow()).toMatchObject({
			status: 'downloading',
			errorMessage: 'Provider inspect failed: rate limited'
		});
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
