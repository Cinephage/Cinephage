/**
 * The import against a real database and the real request service, projector
 * and notification service. Everything that would act (search, library add,
 * external notification) is a mock that must stay untouched.
 */

import {
	chmodSync,
	copyFileSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	truncateSync,
	utimesSync,
	writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import {
	clearTestDb,
	createTestDb,
	destroyTestDb,
	type TestDatabase
} from '../../../test/db-helper';
import { createTestUser } from '../../../test/fixtures/auth.js';
import {
	writeSeerrDatabase,
	type SeerrFixtureRequest,
	type SeerrFixtureUser
} from '../../../test/fixtures/seerr-database.js';
import {
	episodes,
	mediaBrowserServers,
	movies,
	requestNotifications,
	requests,
	seasons,
	series,
	settings,
	user,
	userMediaServerLinks,
	userRequestSettings,
	watchlistAccounts
} from '#lib/server/db/schema.js';

const testDb: TestDatabase = createTestDb();

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	}
}));

const mockLogger = vi.hoisted(() => ({
	info: vi.fn(),
	warn: vi.fn(),
	error: vi.fn(),
	debug: vi.fn(),
	child: vi.fn().mockReturnThis(),
	fatal: vi.fn(),
	trace: vi.fn()
}));
vi.mock('#lib/logging/index.js', () => ({
	logger: mockLogger,
	createChildLogger: vi.fn(() => mockLogger),
	createRequestLogger: vi.fn(() => mockLogger),
	runWithLogContext: vi.fn((_ctx: unknown, fn: () => unknown) => fn())
}));

const effects = vi.hoisted(() => ({
	fetchMovieDetails: vi.fn(),
	fetchSeriesDetails: vi.fn(),
	triggerMovieSearch: vi.fn(),
	triggerSeriesSearch: vi.fn(),
	addMovieToLibrary: vi.fn(),
	addSeriesToLibrary: vi.fn(),
	publishRequestEvent: vi.fn()
}));
vi.mock('#lib/server/library/LibraryAddService.js', () => ({
	fetchMovieDetails: effects.fetchMovieDetails,
	fetchSeriesDetails: effects.fetchSeriesDetails,
	triggerMovieSearch: effects.triggerMovieSearch,
	triggerSeriesSearch: effects.triggerSeriesSearch
}));
vi.mock('#lib/server/library/add/add-movie.js', () => ({
	addMovieToLibrary: effects.addMovieToLibrary
}));
vi.mock('#lib/server/library/add/add-series.js', () => ({
	addSeriesToLibrary: effects.addSeriesToLibrary
}));
vi.mock('#lib/server/notifications/core/app-events.js', () => ({
	publishRequestEvent: effects.publishRequestEvent
}));
vi.mock('#lib/server/streaming/stream-placeholders.js', () => ({
	createMoviePlaceholder: vi.fn(),
	createEpisodePlaceholders: vi.fn(),
	removeMoviePlaceholders: vi.fn(),
	removeEpisodePlaceholders: vi.fn()
}));

const tmdbClient = vi.hoisted(() => ({ isConfigured: vi.fn(), fetch: vi.fn() }));
vi.mock('#lib/server/tmdb.js', async (original) => {
	const actual = await original<typeof import('#lib/server/tmdb.js')>();
	return { ...actual, tmdb: { ...actual.tmdb, ...tmdbClient } };
});

vi.mock('#lib/server/crypto/credentialsCrypto.js', async (importOriginal) => {
	const actual = await importOriginal<typeof import('#lib/server/crypto/credentialsCrypto.js')>();
	return { ...actual, encryptCredential: vi.fn(actual.encryptCredential) };
});

const { encryptCredential } = await import('#lib/server/crypto/credentialsCrypto.js');
const { WatchlistService } = await import('#lib/server/watchlists/WatchlistService.js');
const { SeerrImportService } = await import('./SeerrImportService.js');
const { tmdbCache } = await import('#lib/server/tmdb-cache.js');
const { getRequestAvailabilityProjector } =
	await import('#lib/server/requests/RequestAvailabilityProjector.js');
const { getRequestService } = await import('#lib/server/requests/RequestService.js');
const { getRequestSettingsService } =
	await import('#lib/server/requests/RequestSettingsService.js');

const DATA_DIR = mkdtempSync(join(tmpdir(), 'seerr-import-'));
const FILE = 'db.sqlite3';
const PATH = join(DATA_DIR, 'import', 'seerr', FILE);
const previousDataDir = process.env.DATA_DIR;

const PEOPLE: SeerrFixtureUser[] = [
	{ id: 1, plexId: 100, name: 'owner.example' },
	{ id: 2, plexId: 200, name: 'friend.example' },
	{ id: 3, plexId: 999, name: 'nobody.example' }
];

/** One request per case the mapping distinguishes. */
const HISTORY: SeerrFixtureRequest[] = [
	// completed: in the library, and long gone from it
	{ id: 1, status: 5, tmdbId: 101, by: 2, decidedBy: 1 },
	{ id: 2, status: 5, tmdbId: 999, by: 2, decidedBy: 1 },
	{ id: 3, status: 3, tmdbId: 103, by: 2, decidedBy: 1 },
	{ id: 4, status: 4, tmdbId: 104, by: 2, decidedBy: 1 },
	// approved: complete, wanted and missing, unmonitored, not in the library
	{ id: 5, status: 2, tmdbId: 105, by: 2, decidedBy: 1 },
	{ id: 6, status: 2, tmdbId: 106, by: 2, decidedBy: 1 },
	{ id: 7, status: 2, tmdbId: 107, by: 2, decidedBy: 1 },
	{ id: 8, status: 2, tmdbId: 108, by: 2, decidedBy: 1 },
	// pending: not in the library, and already there
	{ id: 9, status: 1, tmdbId: 109, by: 2 },
	{ id: 10, status: 1, tmdbId: 110, by: 1 },
	// series: season 1 has its file, season 2 does not, season 3 is unknown
	{ id: 11, status: 2, tmdbId: 201, by: 2, type: 'tv', seasons: [1, 0] },
	{ id: 12, status: 2, tmdbId: 201, by: 1, type: 'tv', seasons: [2] },
	{ id: 13, status: 2, tmdbId: 201, by: 2, type: 'tv', seasons: [3] }
];

const EXPECTED: Record<number, string> = {
	101: 'fulfilled',
	999: 'fulfilled',
	103: 'declined',
	104: 'failed',
	105: 'fulfilled',
	106: 'approved',
	107: 'failed',
	108: 'failed',
	109: 'pending',
	110: 'fulfilled'
};

function account(id: string, role: 'admin' | 'user' = 'user') {
	return createTestUser({ id, username: id, email: `${id}@example.invalid`, role });
}

function write(requestRows = HISTORY, users = PEOPLE) {
	writeSeerrDatabase(PATH, { users, requests: requestRows });
}

function addMovie(tmdbId: number, state: { hasFile: boolean; monitored: boolean }) {
	testDb.db
		.insert(movies)
		.values({
			id: `movie-${tmdbId}`,
			tmdbId,
			title: `Library Movie ${tmdbId}`,
			year: 2001,
			path: `movie-${tmdbId}`,
			...state
		})
		.run();
}

function addSeries() {
	testDb.db
		.insert(series)
		.values({
			id: 'series-201',
			tmdbId: 201,
			title: 'Library Show',
			path: 'show',
			monitored: true
		})
		.run();
	for (const [seasonNumber, hasFile] of [
		[1, true],
		[2, false]
	] as const) {
		testDb.db
			.insert(seasons)
			.values({
				id: `season-${seasonNumber}`,
				seriesId: 'series-201',
				seasonNumber,
				monitored: true
			})
			.run();
		testDb.db
			.insert(episodes)
			.values({
				seriesId: 'series-201',
				seasonId: `season-${seasonNumber}`,
				seasonNumber,
				episodeNumber: 1,
				monitored: true,
				hasFile
			})
			.run();
	}
}

const rows = () => testDb.db.select().from(requests).orderBy(requests.id).all();
const movieStatuses = () =>
	Object.fromEntries(
		rows()
			.filter((row) => row.mediaType === 'movie')
			.map((row) => [row.tmdbId, row.status])
	);
const byTmdb = (tmdbId: number) => rows().find((row) => row.tmdbId === tmdbId)!;

function expectNoEffects() {
	for (const [name, effect] of Object.entries(effects)) {
		expect(effect, name).not.toHaveBeenCalled();
	}
	expect(testDb.db.select().from(requestNotifications).all()).toEqual([]);
}

beforeAll(() => {
	process.env.DATA_DIR = DATA_DIR;
});

afterAll(() => {
	if (previousDataDir === undefined) delete process.env.DATA_DIR;
	else process.env.DATA_DIR = previousDataDir;
	rmSync(DATA_DIR, { recursive: true, force: true });
	destroyTestDb(testDb);
});

beforeEach(() => {
	vi.clearAllMocks();
	tmdbClient.isConfigured.mockReset().mockResolvedValue(false);
	tmdbClient.fetch.mockReset();
	rmSync(join(DATA_DIR, 'import'), { recursive: true, force: true });
	clearTestDb(testDb);
	for (const table of [requestNotifications, userRequestSettings, requests, settings, user]) {
		testDb.db.delete(table).run();
	}
	testDb.db
		.insert(user)
		.values([account('owner', 'admin'), account('friend')])
		.run();
	testDb.db
		.insert(mediaBrowserServers)
		.values({
			id: 'plex-1',
			name: 'Home Plex',
			serverType: 'plex',
			host: 'http://plex.test:32400',
			apiKey: 'server-key',
			enabled: true,
			plexSignIn: true
		})
		.run();
	testDb.db
		.insert(userMediaServerLinks)
		.values([
			{ userId: 'owner', serverId: 'plex-1', serverUserId: '100', serverUsername: 'owner' },
			{ userId: 'friend', serverId: 'plex-1', serverUserId: '200', serverUsername: 'friend' }
		])
		.run();

	addMovie(101, { hasFile: true, monitored: true });
	addMovie(105, { hasFile: true, monitored: true });
	addMovie(106, { hasFile: false, monitored: true });
	addMovie(107, { hasFile: false, monitored: false });
	addMovie(110, { hasFile: true, monitored: true });
	addSeries();
	write();
});

describe('preview', () => {
	it('counts what apply would do and writes nothing', async () => {
		const sqlite = testDb.sqlite;
		const before = sqlite.prepare('SELECT total_changes()').pluck().get();
		const source = readFileSync(PATH);

		const report = await new SeerrImportService().preview(FILE);

		expect(sqlite.prepare('SELECT total_changes()').pluck().get()).toBe(before);
		expect(readFileSync(PATH).equals(source)).toBe(true);
		expect(report).toMatchObject({
			applied: false,
			users: { matched: 2, unmatched: [{ seerrId: 3, name: 'nobody.example', requests: 0 }] },
			requests: {
				total: 13,
				imported: 13,
				skipped: {},
				withoutTitle: 5,
				named: 0,
				unnamedBefore: 0
			}
		});
		expect(report.requests.statuses).toEqual(
			expect.arrayContaining([
				{ from: 'completed', to: 'fulfilled', movie: 2, series: 0 },
				{ from: 'approved', to: 'fulfilled', movie: 1, series: 1 },
				{ from: 'approved', to: 'approved', movie: 1, series: 1 },
				{ from: 'approved', to: 'failed', movie: 2, series: 1 },
				{ from: 'pending', to: 'pending', movie: 1, series: 0 }
			])
		);
		expectNoEffects();
	});
});

describe('apply', () => {
	it('maps each status by what the library holds', async () => {
		const report = await new SeerrImportService().apply(FILE);

		expect(report.applied).toBe(true);
		expect(movieStatuses()).toEqual(EXPECTED);
		const shows = rows().filter((row) => row.mediaType === 'series');
		expect(Object.fromEntries(shows.map((row) => [row.seasons!.join(), row.status]))).toEqual({
			'1': 'fulfilled',
			'2': 'approved',
			'3': 'failed'
		});
	});

	it('keeps who asked, who decided, when, and the library link', async () => {
		await new SeerrImportService().apply(FILE);

		expect(byTmdb(101)).toMatchObject({
			requestedBy: 'friend',
			decidedBy: 'owner',
			title: 'Library Movie 101',
			year: 2001,
			movieId: 'movie-101',
			createdAt: '2024-03-01T10:00:00.000Z',
			updatedAt: '2024-03-02T11:30:00.000Z',
			decidedAt: '2024-03-02T11:30:00.000Z',
			fulfilledAt: '2024-03-02T11:30:00.000Z',
			ignoreQuota: true,
			expiresAt: null
		});
		expect(byTmdb(201)).toMatchObject({ seriesId: 'series-201', episodes: [] });
		expect(byTmdb(999)).toMatchObject({ title: 'TMDB 999', movieId: null });
		expect(byTmdb(108).failureReason).toContain('Nothing was started');
		expect(byTmdb(109)).toMatchObject({ decidedBy: null, decidedAt: null });
	});

	it('starts nothing, now or at the next sweep', async () => {
		await new SeerrImportService().apply(FILE);
		const imported = rows();
		expectNoEffects();

		const sweep = await getRequestAvailabilityProjector().runSweep();

		expect(sweep).toMatchObject({
			fulfilledAdvanced: 0,
			expired: 0,
			targetRetries: 0,
			orphanedFailed: 0
		});
		expect(rows()).toEqual(imported);
		expectNoEffects();
	});

	it('uses up no quota', async () => {
		await getRequestSettingsService().saveRequestSettings({
			defaultQuotas: {
				movie: { limit: 1, days: null },
				tv: { limit: 1, days: null },
				music: { limit: null, days: null }
			}
		});
		await new SeerrImportService().apply(FILE);

		const quota = await getRequestService().getQuota('friend', 'user');
		expect(quota.movie.used).toBe(0);
		expect(quota.tv.used).toBe(0);
	});

	it('adds nothing the second time, whatever happened to a request since', async () => {
		const service = new SeerrImportService();
		await service.apply(FILE);
		// Decided here in the meantime. An approval may also drop seasons.
		const later = new Date().toISOString();
		testDb.db
			.update(requests)
			.set({ status: 'cancelled', decidedAt: later, updatedAt: later })
			.where(eq(requests.tmdbId, 109))
			.run();
		testDb.db.update(requests).set({ seasons: [] }).where(eq(requests.tmdbId, 201)).run();
		const before = rows();

		const again = await service.apply(FILE);

		expect(again.requests).toMatchObject({ imported: 0, skipped: { already_imported: 13 } });
		expect(rows()).toEqual(before);
	});

	it('brings a removed request back, as nothing remembers it', async () => {
		const service = new SeerrImportService();
		await service.apply(FILE);
		testDb.db.delete(requests).where(eq(requests.tmdbId, 103)).run();

		expect((await service.apply(FILE)).requests.imported).toBe(1);
		expect(rows()).toHaveLength(13);
	});

	it('adds what a newer copy has more, next to what was imported', async () => {
		const service = new SeerrImportService();
		await service.apply(FILE);
		// Asked again a day later, by the same person and by another one in the same second.
		const createdAt = '2024-03-02 10:00:00';
		write([
			...HISTORY,
			{ id: 20, status: 5, tmdbId: 103, by: 2, createdAt },
			{ id: 21, status: 3, tmdbId: 103, by: 1, createdAt }
		]);

		expect((await service.apply(FILE)).requests).toMatchObject({
			imported: 2,
			skipped: { already_imported: 13 }
		});
		expect(rows().filter((row) => row.tmdbId === 103)).toHaveLength(3);
	});

	it('imports once when two runs overlap', async () => {
		const service = new SeerrImportService();
		await Promise.all([service.apply(FILE), service.apply(FILE)]);
		expect(rows()).toHaveLength(13);
	});

	it('skips the requests of people without an account, and creates none', async () => {
		write([{ id: 1, status: 5, tmdbId: 101, by: 3, decidedBy: 1 }]);
		const service = new SeerrImportService();

		const report = await service.apply(FILE);

		expect(report.users.unmatched).toEqual([{ seerrId: 3, name: 'nobody.example', requests: 1 }]);
		expect(report.requests).toMatchObject({ imported: 0, skipped: { unmatched_user: 1 } });
		expect(testDb.db.select().from(user).all()).toHaveLength(2);

		// Added by the admin afterwards: the next run brings their history.
		testDb.db.insert(user).values(account('late')).run();
		testDb.db
			.insert(userMediaServerLinks)
			.values({ userId: 'late', serverId: 'plex-1', serverUserId: '999', serverUsername: 'late' })
			.run();
		expect((await service.apply(FILE)).requests.imported).toBe(1);
	});

	it('treats a Plex id linked to two accounts as unmatched', async () => {
		testDb.db
			.insert(mediaBrowserServers)
			.values({
				id: 'plex-2',
				name: 'Second Plex',
				serverType: 'plex',
				host: 'http://other.test:32400',
				apiKey: 'server-key'
			})
			.run();
		testDb.db
			.insert(userMediaServerLinks)
			.values({ userId: 'owner', serverId: 'plex-2', serverUserId: '200', serverUsername: 'two' })
			.run();
		write([
			{ id: 1, status: 5, tmdbId: 101, by: 2 },
			{ id: 2, status: 5, tmdbId: 105, by: 1 }
		]);

		const report = await new SeerrImportService().apply(FILE);

		expect(report.users).toMatchObject({ matched: 1, unmatched: [{ seerrId: 2 }, { seerrId: 3 }] });
		expect(rows().map((row) => row.requestedBy)).toEqual(['owner']);
	});

	it('does not match the user id of another kind of server', async () => {
		testDb.db.update(mediaBrowserServers).set({ serverType: 'jellyfin' }).run();
		const report = await new SeerrImportService().apply(FILE);
		expect(report).toMatchObject({ users: { matched: 0 }, requests: { imported: 0 } });
	});

	it('never shows an e-mail address', async () => {
		write(HISTORY, [
			{ id: 2, plexId: 999, name: 'someone@example.invalid' },
			{ id: 3, plexId: null, name: 'nobody.example' }
		]);
		const report = await new SeerrImportService().preview(FILE);
		expect(report.users.unmatched.map(({ name }) => name)).toEqual(['user 2', 'nobody.example']);
		expect(JSON.stringify(report)).not.toContain('@');
	});

	it('gives open requests the quality ceiling of their requester', async () => {
		testDb.db
			.insert(userRequestSettings)
			.values({ userId: 'friend', maxResolution: '1080p' })
			.run();
		await new SeerrImportService().apply(FILE);

		// pending, approved, failed there, not started here
		for (const tmdbId of [109, 106, 104, 108]) {
			expect(byTmdb(tmdbId).maxResolution, String(tmdbId)).toBe('1080p');
		}
		expect(byTmdb(101).maxResolution).toBeNull();
		expect(byTmdb(103).maxResolution).toBeNull();
		// An admin has none.
		expect(
			rows().find((row) => row.status === 'approved' && row.requestedBy === 'owner')
		).toMatchObject({
			maxResolution: null,
			desiredResolution: null,
			scoringProfileId: null,
			streamNow: false
		});
	});

	it('writes nothing when one row cannot be written', async () => {
		testDb.sqlite.exec(`CREATE TRIGGER refuse BEFORE INSERT ON requests WHEN NEW.tmdb_id = 110
			BEGIN SELECT RAISE(ABORT, 'refused'); END`);
		try {
			await expect(new SeerrImportService().apply(FILE)).rejects.toThrow();
		} finally {
			testDb.sqlite.exec('DROP TRIGGER refuse');
		}
		expect(rows()).toEqual([]);
	});

	it('leaves a decider without an account out', async () => {
		write([{ id: 1, status: 5, tmdbId: 101, by: 2, decidedBy: 3 }]);
		await new SeerrImportService().apply(FILE);
		expect(byTmdb(101).decidedBy).toBeNull();
	});

	it('skips and counts what a request cannot hold', async () => {
		write([
			{ id: 1, status: 5, tmdbId: 101, by: 2, is4k: true },
			{ id: 2, status: 5, tmdbId: null, by: 2 },
			{ id: 3, status: 5, tmdbId: 201, by: 2, type: 'tv', seasons: [0] },
			{ id: 4, status: 9, tmdbId: 101, by: 2 },
			{ id: 5, status: 5, tmdbId: 101, by: 2, createdAt: 'soon' },
			{ id: 6, status: 5, tmdbId: 101, by: 2, type: 'music' }
		]);

		const report = await new SeerrImportService().apply(FILE);

		expect(report.requests.skipped).toEqual({
			'4k': 1,
			missing_media: 1,
			no_seasons: 1,
			unknown_status: 1,
			invalid_date: 1,
			unsupported_type: 1
		});
		expect(rows()).toEqual([]);
	});

	it('skips a status it does not know, whatever it looks like', async () => {
		const sqlite = new Database(PATH);
		sqlite.exec(`
			UPDATE media_request SET status = 'constructor' WHERE id = 1;
			UPDATE media_request SET status = 0 WHERE id = 2;
		`);
		sqlite.close();

		const report = await new SeerrImportService().apply(FILE);

		expect(report.requests).toMatchObject({ imported: 11, skipped: { unknown_status: 2 } });
		expect(byTmdb(101)).toBeUndefined();
	});

	it('opens a title only once, for the first who asked', async () => {
		const at = (day: number) => ({ createdAt: `2024-03-0${day} 10:00:00` });
		write([
			{ id: 1, status: 1, tmdbId: 109, by: 1, ...at(3) },
			{ id: 2, status: 1, tmdbId: 109, by: 2, ...at(2) },
			// Finished ones are history, and stay.
			{ id: 3, status: 3, tmdbId: 109, by: 2, ...at(1) },
			{ id: 4, status: 5, tmdbId: 109, by: 1, ...at(4) },
			// Other seasons of a show are another request.
			{ id: 5, status: 1, tmdbId: 202, by: 1, type: 'tv', seasons: [1, 2], ...at(1) },
			{ id: 6, status: 1, tmdbId: 202, by: 2, type: 'tv', seasons: [2, 3], ...at(2) },
			{ id: 7, status: 1, tmdbId: 202, by: 2, type: 'tv', seasons: [3], ...at(3) }
		]);
		const service = new SeerrImportService();

		expect((await service.apply(FILE)).requests).toMatchObject({
			imported: 5,
			skipped: { already_requested: 2 }
		});
		const open = rows().filter((row) => row.status === 'pending');
		expect(open.map((row) => [row.tmdbId, row.requestedBy, row.seasons]).sort()).toEqual([
			[109, 'friend', null],
			[202, 'friend', [3]],
			[202, 'owner', [1, 2]]
		]);

		// Declined here since: the one left out does not take its place.
		testDb.db.update(requests).set({ status: 'declined' }).run();
		expect((await service.apply(FILE)).requests).toMatchObject({
			imported: 0,
			skipped: { already_imported: 5, already_requested: 2 }
		});
	});

	it('does not duplicate requests Cinephage already has', async () => {
		const own = (values: { tmdbId: number; requestedBy: string; status: string }) =>
			testDb.db
				.insert(requests)
				.values({ mediaType: 'movie', title: 'Own', ...values })
				.run();
		// The same person asked here too.
		own({ tmdbId: 101, requestedBy: 'friend', status: 'fulfilled' });
		// Somebody else has an open request: a second open one is not added...
		own({ tmdbId: 109, requestedBy: 'owner', status: 'pending' });
		// ...but their history does not stand in the way of a finished one.
		own({ tmdbId: 103, requestedBy: 'owner', status: 'declined' });

		const report = await new SeerrImportService().apply(FILE);

		expect(report.requests.skipped).toEqual({ already_requested: 2 });
		expect(rows().filter((row) => row.tmdbId === 103)).toHaveLength(2);
	});
});

describe('Plex tokens', () => {
	const OWNER_TOKEN = 'invented-token-of-the-owner';
	const FRIEND_TOKEN = 'invented-token-of-the-friend';
	const accounts = () => testDb.db.select().from(watchlistAccounts).all();
	const fetched = vi.fn();

	beforeEach(() => {
		write(HISTORY, [
			{ ...PEOPLE[0], plexToken: OWNER_TOKEN },
			{ ...PEOPLE[1], plexToken: FRIEND_TOKEN },
			{ ...PEOPLE[2], plexToken: 'invented-token-of-a-stranger' }
		]);
		fetched.mockReset();
		vi.stubGlobal('fetch', fetched);
	});
	afterEach(() => vi.unstubAllGlobals());

	const NONE_ON = { links: 0, movies: 0, series: 0 };
	const counts = (changes: object = {}) => ({
		available: 2,
		linked: 0,
		banned: 0,
		invalid: 0,
		watchlistOn: NONE_ON,
		...changes
	});

	/** An Error is `{}` to JSON: show its message, stack, cause and the rest. */
	const spelledOut = (_key: string, value: unknown) =>
		value instanceof Error
			? Object.fromEntries(
					['name', ...Object.getOwnPropertyNames(value)].map((key) => [
						key,
						(value as unknown as Record<string, unknown>)[key]
					])
				)
			: value;

	/** Everything that leaves the import, and every row it can write. */
	const visible = (...answers: unknown[]) =>
		JSON.stringify(
			[answers, Object.values(mockLogger).map((fn) => fn.mock.calls), accounts(), rows()],
			spelledOut
		);

	it('are only counted unless asked for, without reading them', async () => {
		const prepare = vi.spyOn(Database.prototype, 'prepare');
		const service = new SeerrImportService();
		const answers = [await service.preview(FILE), await service.apply(FILE)];
		const columns = prepare.mock.calls.map(
			([sql]) => /^\s*SELECT\b([^]*?)\bFROM\b/i.exec(sql)?.[1] ?? ''
		);
		prepare.mockRestore();

		expect(columns.filter((list) => list.includes('plexToken'))).toEqual([]);
		expect(answers.map(({ plexTokens }) => plexTokens)).toEqual([counts(), counts()]);
		expect(accounts()).toEqual([]);
		expect(visible(answers)).not.toContain('invented-token');
	});

	it('become links that are switched off, encrypted, and shown nowhere', async () => {
		const answer = await new SeerrImportService().apply(FILE, { includePlexTokens: true });

		expect(answer.plexTokens).toEqual(counts({ results: { adopted: 2 } }));
		expect(accounts().map(({ userId, username }) => [userId, username])).toEqual([
			['owner', 'owner.example'],
			['friend', 'friend.example']
		]);
		for (const account of accounts()) {
			expect(account).toMatchObject({ provider: 'plex', enabled: false, lastSyncedAt: null });
		}
		expect(visible(answer)).not.toContain('invented-token');
		// Neither read nor synced: that is up to the scheduled sync, once switched on.
		await new WatchlistService().syncAll();
		expect(fetched).not.toHaveBeenCalled();
		expectNoEffects();
	});

	it('are what the watchlist sync uses, which requests nothing at first', async () => {
		await new SeerrImportService().apply(FILE, { includePlexTokens: true });
		const before = rows();
		const id = accounts().find(({ userId }) => userId === 'friend')!.id;
		fetched.mockImplementation(async () =>
			Response.json({
				MediaContainer: {
					totalSize: 1,
					Metadata: [{ ratingKey: 'a', type: 'movie', title: 'Invented Movie' }]
				}
			})
		);

		const watchlists = new WatchlistService();
		await watchlists.update('friend', id, { enabled: true });
		expect(await watchlists.syncAll()).toEqual({ requested: 0, errors: 0 });

		expect(fetched).toHaveBeenCalledTimes(1);
		expect(fetched.mock.calls[0][1].headers['X-Plex-Token']).toBe(FRIEND_TOKEN);
		expect((await watchlists.overview('friend')).accounts).toMatchObject([
			{ enabled: true, lastIssue: null, existingCount: 1, requestedCount: 0 }
		]);
		expect(rows()).toEqual(before);
	});

	it('do not replace a link the person has', async () => {
		const linked = { id: 'own', userId: 'owner', provider: 'plex', accessToken: 'sealed' } as const;
		testDb.db.insert(watchlistAccounts).values(linked).run();
		const service = new SeerrImportService();

		const first = await service.apply(FILE, { includePlexTokens: true });
		const before = accounts();
		const second = await service.apply(FILE, { includePlexTokens: true });

		expect(first.plexTokens.results).toEqual({ adopted: 1, kept_existing: 1 });
		expect(first.plexTokens).toMatchObject({ available: 1, linked: 1 });
		expect(second.plexTokens).toMatchObject({
			available: 0,
			linked: 2,
			results: { kept_existing: 2 }
		});
		expect(before.find(({ userId }) => userId === 'owner')).toMatchObject({
			...linked,
			enabled: true
		});
		expect(accounts()).toEqual(before);
	});

	it('are counted as failed without repeating the error', async () => {
		vi.mocked(encryptCredential).mockImplementationOnce((_purpose, _id, token) => {
			throw new Error(`could not store ${token}`);
		});

		const answer = await new SeerrImportService().apply(FILE, { includePlexTokens: true });

		expect(answer.plexTokens.results).toEqual({ failed: 1, adopted: 1 });
		expect(rows()).toHaveLength(13);
		expect(mockLogger.warn.mock.calls).toEqual([['[SeerrImport] Could not store a Plex link']]);
		expect(visible(answer)).not.toContain('invented-token');
	});

	it('that cannot be read do not make the import look failed', async () => {
		const original = Database.prototype.prepare;
		const prepare = vi.spyOn(Database.prototype, 'prepare');
		prepare.mockImplementation(function (this: Database.Database, sql: string) {
			if (/^SELECT id, plexToken/.test(sql)) throw new Error(`broken at ${FRIEND_TOKEN}`);
			return original.call(this, sql);
		} as never);
		let answer: Awaited<ReturnType<InstanceType<typeof SeerrImportService>['apply']>>;
		try {
			answer = await new SeerrImportService().apply(FILE, { includePlexTokens: true });
		} finally {
			prepare.mockRestore();
		}

		expect(answer).toMatchObject({
			applied: true,
			requests: { imported: 13 },
			plexTokens: { available: 2, results: { not_read: 2 } }
		});
		expect(rows()).toHaveLength(13);
		expect(accounts()).toEqual([]);
		expect(mockLogger.warn.mock.calls).toEqual([['[SeerrImport] Could not read the Plex tokens']]);
		expect(visible(answer)).not.toMatch(/invented-token|broken at/);
	});

	it('do not wait for TMDB, also when only names are missing', async () => {
		write([{ id: 1, status: 5, tmdbId: 999, by: 2 }], [{ ...PEOPLE[1], plexToken: FRIEND_TOKEN }]);
		const service = new SeerrImportService();
		await service.apply(FILE);
		let fail: (error: Error) => void = () => {};
		tmdbClient.isConfigured.mockResolvedValue(true);
		tmdbClient.fetch.mockReturnValue(new Promise((_, reject) => (fail = reject)));

		const run = service.apply(FILE, { includePlexTokens: true });
		await vi.waitFor(() => expect(tmdbClient.fetch).toHaveBeenCalled());
		expect(accounts()).toHaveLength(1);
		fail(new Error('fetch failed'));

		expect(await run).toMatchObject({
			requests: { imported: 0, unnamedBefore: 1, namedBefore: 0 },
			plexTokens: { available: 1, results: { adopted: 1 } }
		});
	});

	it('go to nobody when a Plex account is linked to two users', async () => {
		testDb.db
			.insert(mediaBrowserServers)
			.values({
				id: 'plex-2',
				name: 'Other Plex',
				serverType: 'plex',
				host: 'http://other.plex.test:32400',
				apiKey: 'server-key',
				enabled: true,
				plexSignIn: true
			})
			.run();
		testDb.db
			.insert(userMediaServerLinks)
			.values({ userId: 'owner', serverId: 'plex-2', serverUserId: '200', serverUsername: 'x' })
			.run();

		const answer = await new SeerrImportService().apply(FILE, { includePlexTokens: true });

		expect(answer.plexTokens).toEqual(counts({ available: 1, results: { adopted: 1 } }));
		expect(accounts().map(({ userId }) => userId)).toEqual(['owner']);
	});

	it('do nothing when no person with a token is matched', async () => {
		testDb.db.delete(userMediaServerLinks).run();

		const answer = await new SeerrImportService().apply(FILE, { includePlexTokens: true });

		expect(answer.plexTokens).toEqual(counts({ available: 0, results: {} }));
		expect(accounts()).toEqual([]);
	});

	it('are not there for an empty value', async () => {
		write(HISTORY, [{ ...PEOPLE[0], plexToken: '' }, PEOPLE[1]]);

		const answer = await new SeerrImportService().apply(FILE, { includePlexTokens: true });

		expect(answer.plexTokens).toEqual(counts({ available: 0, results: {} }));
		expect(accounts()).toEqual([]);
	});

	it('can be taken over after the history, and stay when it runs without them', async () => {
		const service = new SeerrImportService();
		await service.apply(FILE);
		const later = await service.apply(FILE, { includePlexTokens: true });
		const links = accounts();
		const without = await service.apply(FILE);

		expect(later).toMatchObject({
			requests: { imported: 0 },
			plexTokens: { available: 2, results: { adopted: 2 } }
		});
		expect(without.plexTokens).toEqual(counts({ available: 0, linked: 2 }));
		expect(accounts()).toEqual(links);
	});

	// Nothing remembers a removed link: only asking for the tokens brings it back.
	it('come back, switched off, when a removed link is asked for again', async () => {
		const service = new SeerrImportService();
		await service.apply(FILE, { includePlexTokens: true });
		const id = accounts().find(({ userId }) => userId === 'friend')!.id;
		await new WatchlistService().unlink('friend', id);
		await service.apply(FILE);
		expect(accounts()).toHaveLength(1);

		const again = await service.apply(FILE, { includePlexTokens: true });

		expect(again.plexTokens.results).toEqual({ adopted: 1, kept_existing: 1 });
		expect(accounts().find(({ userId }) => userId === 'friend')).toMatchObject({ enabled: false });
	});

	it('that Plex refuses are only noticed by the sync', async () => {
		await new SeerrImportService().apply(FILE, { includePlexTokens: true });
		const id = accounts().find(({ userId }) => userId === 'friend')!.id;
		fetched.mockImplementation(async () => new Response(null, { status: 401 }));
		const watchlists = new WatchlistService();
		await watchlists.update('friend', id, { enabled: true });
		await watchlists.syncAll();

		expect((await watchlists.overview('friend')).accounts).toMatchObject([
			{ lastIssue: 'auth', lastSyncedAt: null, requestedCount: 0 }
		]);
		expect(visible()).not.toContain('invented-token');
	});

	it('do not wait for the season list of a reordered series', async () => {
		testDb.db
			.update(series)
			.set({ episodeOrdering: 'tmdb_group', episodeGroupId: 'group-1' })
			.run();
		write(
			[{ id: 1, status: 1, tmdbId: 201, by: 2, type: 'tv', seasons: [1] }],
			[{ ...PEOPLE[1], plexToken: FRIEND_TOKEN }]
		);
		tmdbCache.invalidate();
		let fail: (error: Error) => void = () => {};
		tmdbClient.fetch.mockReturnValue(new Promise((_, reject) => (fail = reject)));

		const run = new SeerrImportService().apply(FILE, { includePlexTokens: true });
		await vi.waitFor(() => expect(tmdbClient.fetch).toHaveBeenCalled());
		expect(accounts()).toHaveLength(1);
		fail(new Error('fetch failed'));

		expect(await run).toMatchObject({
			requests: { imported: 0, skipped: { order_unknown: 1 } },
			plexTokens: { results: { adopted: 1 } }
		});
	});

	const ban = (id: string) =>
		testDb.db.update(user).set({ banned: 1 }).where(eq(user.id, id)).run();

	it('of a banned account are only counted by the preview', async () => {
		ban('friend');

		const answer = await new SeerrImportService().preview(FILE);

		expect(answer.plexTokens).toEqual(counts({ available: 1, banned: 1 }));
		expect(accounts()).toEqual([]);
	});

	it('of a banned account are not stored', async () => {
		ban('friend');

		const answer = await new SeerrImportService().apply(FILE, { includePlexTokens: true });

		expect(answer.plexTokens).toEqual(counts({ available: 1, banned: 1, results: { adopted: 1 } }));
		expect(accounts().map(({ userId }) => userId)).toEqual(['owner']);
		// Their history is imported like anybody's.
		expect(rows().filter((row) => row.requestedBy === 'friend')).not.toEqual([]);
	});

	it('are logged as soon as they are made, also when the import then fails', async () => {
		const transaction = vi.spyOn(testDb.db, 'transaction').mockImplementationOnce(() => {
			throw new Error('disk full');
		});

		await expect(new SeerrImportService().apply(FILE, { includePlexTokens: true })).rejects.toThrow(
			'disk full'
		);
		transaction.mockRestore();

		expect(accounts()).toHaveLength(2);
		expect(mockLogger.info).toHaveBeenCalledWith(
			{ plexTokens: counts({ results: { adopted: 2 } }) },
			'[SeerrImport] Linked watchlists'
		);
	});

	it.each([
		['an inner newline', 'invented-token-a\ninvented-token-b'],
		['a trailing newline', 'invented-token\n'],
		['a space', 'invented token'],
		['a NUL', 'invented-token\u0000\nmore'],
		['a letter outside ASCII', 'invented-t\u00f6ken'],
		['too many characters', 'x'.repeat(4097)]
	])('are not taken from a value with %s', async (_name, value) => {
		write(HISTORY, [{ ...PEOPLE[0], plexToken: value }, PEOPLE[1]]);
		const service = new SeerrImportService();
		const preview = await service.preview(FILE);

		const answer = await service.apply(FILE, { includePlexTokens: true });

		expect(preview.plexTokens).toEqual(counts({ available: 0, invalid: 1 }));
		expect(answer.plexTokens).toEqual(counts({ available: 0, invalid: 1, results: {} }));
		expect(accounts()).toEqual([]);
		expect(visible(preview, answer)).not.toMatch(/invented.t|xxxxxxxx/);
	});

	it('are taken from the longest value and the form of a JWT', async () => {
		write(HISTORY, [
			{ ...PEOPLE[0], plexToken: 'x'.repeat(4096) },
			{ ...PEOPLE[1], plexToken: 'aaa.bbb_b.ccc-c' }
		]);

		const answer = await new SeerrImportService().apply(FILE, { includePlexTokens: true });

		expect(answer.plexTokens.results).toEqual({ adopted: 2 });
	});

	describe('with the watchlist setting of Seerr', () => {
		const REQUEST = 32;
		const REQUEST_MOVIE = 262144;
		const REQUEST_TV = 524288;
		const AUTO_REQUEST = 8388608;
		const AUTO_MOVIE = 16777216;
		const AUTO_TV = 33554432;
		const ALL = REQUEST | AUTO_REQUEST;
		const BOTH = { movies: 1, series: 1 };
		const KEEP = { includePlexTokens: true, keepWatchlistSetting: true };

		const person = (permissions: number, settings?: { movies?: unknown; series?: unknown }) =>
			write(HISTORY, [{ ...PEOPLE[1], plexToken: FRIEND_TOKEN, permissions, settings }]);
		const link = () => {
			const [{ enabled, requestMovies, requestSeries }] = accounts();
			return { enabled, requestMovies, requestSeries };
		};
		const OFF = { enabled: false, requestMovies: true, requestSeries: true };

		it.each([
			['both on', ALL, BOTH, true, true],
			['an admin', 2, BOTH, true, true],
			['the permissions per media type', REQUEST_MOVIE | AUTO_MOVIE, BOTH, true, false],
			['the same for series', REQUEST_TV | AUTO_TV, BOTH, false, true],
			['only films', ALL, { movies: 1, series: 0 }, true, false],
			['only series', ALL, { series: 1 }, false, true],
			['the setting off', ALL, { movies: 0, series: 0 }, false, false],
			['no settings row', ALL, undefined, false, false],
			['unknown values', ALL, { movies: 'true', series: 2 }, false, false],
			['no permission to have requests made', REQUEST, BOTH, false, false],
			['no permission to request', AUTO_REQUEST, BOTH, false, false],
			['negative permissions', -1, BOTH, false, false],
			['permissions that are no whole number', 2.5, BOTH, false, false]
		])('for %s', async (_name, permissions, settings, movies, shows) => {
			person(permissions, settings);
			const service = new SeerrImportService();
			const on = {
				links: Number(movies || shows),
				movies: Number(movies),
				series: Number(shows)
			};
			const preview = await service.preview(FILE);

			const answer = await service.apply(FILE, KEEP);

			expect(preview.plexTokens).toEqual(counts({ available: 1, watchlistOn: on }));
			expect(answer.plexTokens).toEqual({
				...preview.plexTokens,
				results: { adopted: 1 },
				switchedOn: on
			});
			expect(link()).toEqual(
				on.links ? { enabled: true, requestMovies: movies, requestSeries: shows } : OFF
			);
		});

		it.each([
			['no table of settings', ['DROP TABLE user_settings'], 'table user_settings'],
			[
				'no watchlist columns',
				[
					'ALTER TABLE user_settings DROP COLUMN watchlistSyncMovies',
					'ALTER TABLE user_settings DROP COLUMN watchlistSyncTv'
				],
				'user_settings.watchlistSyncMovies, user_settings.watchlistSyncTv'
			],
			['no permissions', ['ALTER TABLE "user" DROP COLUMN permissions'], 'user.permissions']
		])('is all that needs more of a file with %s', async (_name, statements, lacking) => {
			person(ALL, BOTH);
			const sqlite = new Database(PATH);
			for (const statement of statements) sqlite.exec(statement);
			sqlite.close();
			const service = new SeerrImportService();

			expect((await service.preview(FILE)).plexTokens).toEqual(counts({ available: 1 }));
			await expect(service.apply(FILE, KEEP)).rejects.toMatchObject({
				statusCode: 400,
				message: expect.stringContaining(`lacks: ${lacking}`)
			});
			expect(rows()).toEqual([]);
			expect(accounts()).toEqual([]);

			expect(await service.apply(FILE)).toMatchObject({ applied: true });
			const answer = await service.apply(FILE, { includePlexTokens: true });
			expect(answer.plexTokens.results).toEqual({ adopted: 1 });
			expect(link()).toEqual(OFF);
		});

		it('leaves the link switched off unless asked to keep it', async () => {
			person(ALL, BOTH);

			const answer = await new SeerrImportService().apply(FILE, { includePlexTokens: true });

			expect(answer.plexTokens.switchedOn).toBeUndefined();
			expect(link()).toEqual(OFF);
		});

		it('does nothing without the tokens', async () => {
			person(ALL, BOTH);

			await new SeerrImportService().apply(FILE, { keepWatchlistSetting: true });

			expect(accounts()).toEqual([]);
		});

		it('never touches a link the person has', async () => {
			person(ALL, BOTH);
			const service = new SeerrImportService();
			await service.apply(FILE, { includePlexTokens: true });
			const before = accounts();

			const answer = await service.apply(FILE, KEEP);

			expect(answer.plexTokens).toMatchObject({
				linked: 1,
				results: { kept_existing: 1 },
				switchedOn: NONE_ON
			});
			expect(accounts()).toEqual(before);
		});

		it('skips a banned account', async () => {
			person(ALL, BOTH);
			ban('friend');

			const answer = await new SeerrImportService().apply(FILE, KEEP);

			expect(answer.plexTokens).toMatchObject({ banned: 1, switchedOn: NONE_ON });
			expect(accounts()).toEqual([]);
		});

		it('requests nothing that was on the watchlist already', async () => {
			person(ALL, BOTH);
			await new SeerrImportService().apply(FILE, KEEP);
			const before = rows();
			fetched.mockImplementation(async () =>
				Response.json({
					MediaContainer: {
						totalSize: 1,
						Metadata: [{ ratingKey: 'a', type: 'movie', title: 'Invented Movie' }]
					}
				})
			);

			expect(await new WatchlistService().syncAll()).toEqual({ requested: 0, errors: 0 });

			expect(fetched).toHaveBeenCalledTimes(1);
			expect(rows()).toEqual(before);
		});
	});

	it('are not there in a file without the token column', async () => {
		const sqlite = new Database(PATH);
		sqlite.exec('ALTER TABLE "user" DROP COLUMN plexToken');
		sqlite.close();

		const answer = await new SeerrImportService().apply(FILE, { includePlexTokens: true });

		expect(answer).toMatchObject({ applied: true, requests: { imported: 13 } });
		expect(answer.plexTokens).toEqual(counts({ available: 0, results: {} }));
	});

	it('keep no e-mail address as the name of the link', async () => {
		write([], [{ id: 2, plexId: 200, name: 'a@example.invalid', plexToken: FRIEND_TOKEN }]);
		await new SeerrImportService().apply(FILE, { includePlexTokens: true });
		expect(accounts()[0].username).toBeNull();
	});
});

describe('the file', () => {
	const preview = (name: string) => new SeerrImportService().preview(name);

	it('must be a plain name inside the import folder', async () => {
		for (const name of ['../db.sqlite3', '/etc/passwd', 'a/b', '..', '.hidden', '']) {
			await expect(preview(name), name).rejects.toMatchObject({ statusCode: 400 });
		}
		await expect(preview('absent.db')).rejects.toMatchObject({ statusCode: 404 });
	});

	it('must not be a link or a folder', async () => {
		symlinkSync(PATH, join(DATA_DIR, 'import', 'seerr', 'link.db'));
		await expect(preview('link.db')).rejects.toThrow('is a link');
		mkdirSync(join(DATA_DIR, 'import', 'seerr', 'folder.db'));
		await expect(preview('folder.db')).rejects.toThrow('not a regular file');
		mkdirSync(`${PATH}-journal`);
		await expect(preview(FILE)).rejects.toThrow('-journal is not a regular file');
	});

	it('must not be reached through a linked folder or side file', async () => {
		symlinkSync(join(DATA_DIR, 'elsewhere'), `${PATH}-journal`);
		await expect(preview(FILE)).rejects.toThrow('is a link');
		rmSync(`${PATH}-journal`);

		const folder = join(DATA_DIR, 'import', 'seerr');
		renameSync(folder, join(DATA_DIR, 'real'));
		symlinkSync(join(DATA_DIR, 'real'), folder);
		try {
			await expect(preview(FILE)).rejects.toThrow('seerr is a link');
		} finally {
			rmSync(folder);
			renameSync(join(DATA_DIR, 'real'), folder);
		}
	});

	it('is refused when too large, side files included', async () => {
		writeFileSync(`${PATH}-wal`, '');
		truncateSync(`${PATH}-wal`, 512 * 1024 * 1024);
		await expect(preview(FILE)).rejects.toMatchObject({
			statusCode: 400,
			message: expect.stringContaining('too large')
		});
	});

	it('is refused when a table has too many rows', async () => {
		const sqlite = new Database(PATH);
		sqlite.exec(`
			WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n LIMIT 500001)
			INSERT INTO season_request (seasonNumber) SELECT x FROM n;
		`);
		sqlite.close();
		await expect(preview(FILE)).rejects.toMatchObject({
			statusCode: 400,
			message: expect.stringContaining('season_request has too many rows')
		});
	});

	it.each([
		['DROP TABLE season_request', 'there is no table season_request'],
		['ALTER TABLE media_request DROP COLUMN is4k', 'table media_request lacks is4k']
	])('is refused after %s', async (statement, message) => {
		const sqlite = new Database(PATH);
		sqlite.exec(statement);
		sqlite.close();
		await expect(preview(FILE)).rejects.toMatchObject({
			statusCode: 400,
			message: expect.stringContaining(message)
		});
	});

	it('is refused when damaged', async () => {
		const bytes = readFileSync(PATH);
		const broken = join(DATA_DIR, 'import', 'seerr', 'broken.db');
		// Everything behind the schema overwritten, as by a broken copy.
		bytes.fill(0x5a, 4096);
		writeFileSync(broken, bytes);

		await expect(preview('broken.db')).rejects.toMatchObject({
			statusCode: 400,
			message: expect.stringMatching(/^broken\.db cannot be read.*\(SQLITE_/)
		});
	});

	// Their rows come from a view, so reading them would run it. SQLite finds a
	// table in any capitals.
	it.each([
		['a view', 'season_request', 'CREATE VIEW season_request AS SELECT * FROM computed'],
		['a view', 'Season_Request', 'CREATE VIEW Season_Request AS SELECT * FROM computed'],
		[
			'virtual',
			'season_request',
			`CREATE VIRTUAL TABLE season_request USING fts5(requestId, seasonNumber, content='computed')`
		],
		[
			'virtual',
			'Season_Request',
			`CREATE VIRTUAL TABLE Season_Request USING fts5(requestId, seasonNumber, content='computed')`
		]
	])('is refused when a table is %s, named %s', async (_kind, _name, statement) => {
		const sqlite = new Database(PATH);
		sqlite.exec(`
			DROP TABLE season_request;
			CREATE VIEW computed AS
				WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n LIMIT 5)
				SELECT x AS rowid, x AS requestId, x AS seasonNumber FROM n;
			${statement};
		`);
		sqlite.close();

		await expect(preview(FILE)).rejects.toMatchObject({
			statusCode: 400,
			message: expect.stringContaining('season_request is not an ordinary table')
		});
	});

	it('is read when an ordinary table has other capitals', async () => {
		const sqlite = new Database(PATH);
		sqlite.exec(`
			ALTER TABLE season_request RENAME TO moved;
			ALTER TABLE moved RENAME TO Season_Request;
		`);
		sqlite.close();

		expect((await preview(FILE)).requests.imported).toBe(13);
	});

	it('is read with what is only in its -wal, and not changed', async () => {
		const copy = join(DATA_DIR, 'import', 'seerr', 'copy.db');
		const seerr = new Database(PATH);
		seerr.pragma('wal_autocheckpoint = 0');
		seerr.exec('UPDATE media_request SET status = 3 WHERE id = 1');
		// Copied while it runs. Opened for writing, SQLite would move the -wal into the copy.
		for (const suffix of ['', '-wal']) copyFileSync(PATH + suffix, copy + suffix);
		seerr.close();
		const past = new Date('2024-01-01T00:00:00Z');
		utimesSync(copy, past, past);
		const bytes = readFileSync(copy);

		await preview('copy.db');
		await new SeerrImportService().apply('copy.db');

		expect(byTmdb(101).status).toBe('declined');
		expect(readFileSync(copy).equals(bytes)).toBe(true);
		expect(statSync(copy).mtimeMs).toBe(past.getTime());
	});

	it('is opened read-only, and its schema may not call functions', async () => {
		const pragma = vi.spyOn(Database.prototype, 'pragma');
		const prepare = vi.spyOn(Database.prototype, 'prepare');
		try {
			await preview(FILE);
			const contexts = prepare.mock.contexts as Database.Database[];
			const opened = contexts.filter((context) => context.name === PATH);
			expect(opened.length).toBeGreaterThan(0);
			expect(opened.every((context) => context.readonly)).toBe(true);
			expect(pragma).toHaveBeenCalledWith('trusted_schema = OFF');
			// Before anything is read.
			expect(pragma.mock.invocationCallOrder[0]).toBeLessThan(
				prepare.mock.invocationCallOrder[contexts.indexOf(opened[0])]
			);
		} finally {
			pragma.mockRestore();
			prepare.mockRestore();
		}
	});

	// Root may write anywhere, and on Windows a read-only folder still takes files,
	// so there is nothing to see in either case.
	it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
		'says when the folder cannot be written to',
		async () => {
			const folder = join(DATA_DIR, 'import', 'seerr');
			chmodSync(folder, 0o500);
			try {
				await expect(preview(FILE)).rejects.toThrow('import folder is not writable');
			} finally {
				chmodSync(folder, 0o700);
			}
		}
	);

	it('takes values of the wrong type for missing ones', async () => {
		const sqlite = new Database(PATH);
		sqlite.exec(`
			UPDATE media SET tmdbId = 'abc' WHERE id = 1;
			UPDATE media_request SET createdAt = x'00' WHERE id = 2;
		`);
		sqlite.close();

		const report = await preview(FILE);

		expect(report.requests.skipped).toEqual({ missing_media: 1, invalid_date: 1 });
	});

	it('must be a Seerr database', async () => {
		const folder = join(DATA_DIR, 'import', 'seerr');
		writeFileSync(join(folder, 'notes.db'), 'not a database, only some text '.repeat(10));
		await expect(preview('notes.db')).rejects.toMatchObject({ statusCode: 400 });
		writeFileSync(join(folder, 'empty.db'), '');
		await expect(preview('empty.db')).rejects.toThrow('Not a Seerr database');
	});
});

describe('titles from TMDB', () => {
	const UNKNOWN = 'TMDB Error: The resource you requested could not be found.';
	const answer = async (endpoint: string) =>
		endpoint.startsWith('/tv/')
			? { name: 'Gone Show', poster_path: '/show.jpg', first_air_date: '2011-04-17' }
			: { title: 'Gone Movie', poster_path: '/movie.jpg', release_date: '1999-03-31' };
	const gone = (count: number): SeerrFixtureRequest[] =>
		Array.from({ length: count }, (_, i) => ({ id: i + 1, status: 5, tmdbId: 900 + i, by: 2 }));
	const titles = () => rows().map((row) => row.title);

	beforeEach(() => {
		tmdbClient.isConfigured.mockResolvedValue(true);
		tmdbClient.fetch.mockImplementation(answer);
	});

	it('names films and series the library does not have, at import only', async () => {
		write([
			{ id: 1, status: 5, tmdbId: 999, by: 2 },
			{ id: 2, status: 5, tmdbId: 999, by: 1 },
			{ id: 3, status: 5, tmdbId: 888, by: 2, type: 'tv', seasons: [1] },
			{ id: 4, status: 5, tmdbId: 101, by: 2 }
		]);
		const service = new SeerrImportService();

		expect((await service.preview(FILE)).requests).toMatchObject({ withoutTitle: 3, named: 0 });
		expect(tmdbClient.fetch).not.toHaveBeenCalled();
		const report = await service.apply(FILE);

		expect(report.requests).toMatchObject({ withoutTitle: 3, named: 3, unnamedBefore: 0 });
		expect(byTmdb(999)).toMatchObject({
			title: 'Gone Movie',
			posterPath: '/movie.jpg',
			year: 1999
		});
		expect(byTmdb(888)).toMatchObject({ title: 'Gone Show', posterPath: '/show.jpg', year: 2011 });
		expect(byTmdb(101).title).toBe('Library Movie 101');
		// Once per title, and not for the one in the library.
		expect(tmdbClient.fetch.mock.calls.map(([endpoint]) => endpoint).sort()).toEqual([
			'/movie/999',
			'/tv/888'
		]);
		expectNoEffects();
	});

	it('keeps the number when TMDB is not configured', async () => {
		tmdbClient.isConfigured.mockResolvedValue(false);
		write(gone(1));

		const report = await new SeerrImportService().apply(FILE);

		expect(report.requests).toMatchObject({ imported: 1, withoutTitle: 1, named: 0 });
		expect(titles()).toEqual(['TMDB 900']);
		expect(tmdbClient.fetch).not.toHaveBeenCalled();
	});

	it('keeps asking past ids TMDB does not have', async () => {
		tmdbClient.fetch.mockImplementation(async (endpoint: string) => {
			if (endpoint !== '/movie/911') throw new Error(UNKNOWN);
			return answer(endpoint);
		});
		write(gone(12));

		const report = await new SeerrImportService().apply(FILE);

		expect(report.requests).toMatchObject({ withoutTitle: 12, named: 1 });
		expect(tmdbClient.fetch).toHaveBeenCalledTimes(12);
		expect(byTmdb(900).title).toBe('TMDB 900');
	});

	it('gives up after a round of failures and imports all the same', async () => {
		tmdbClient.fetch.mockRejectedValue(new Error('fetch failed'));
		write(gone(30));

		const report = await new SeerrImportService().apply(FILE);

		expect(report.requests).toMatchObject({ imported: 30, named: 0 });
		expect(tmdbClient.fetch).toHaveBeenCalledTimes(4);
	});

	it('does not wait for a TMDB that does not answer', async () => {
		tmdbClient.fetch.mockReturnValue(new Promise(() => {}));
		write(gone(30));
		vi.useFakeTimers();
		try {
			const run = new SeerrImportService().apply(FILE);
			await vi.advanceTimersByTimeAsync(10_000);

			expect((await run).requests).toMatchObject({ imported: 30, named: 0 });
			expect(tmdbClient.fetch).toHaveBeenCalledTimes(4);
			const [, options] = tmdbClient.fetch.mock.calls[0];
			expect(options.signal.aborted).toBe(true);
		} finally {
			vi.useRealTimers();
		}
	});

	it('stops after a fixed total time, however slow the answers', async () => {
		tmdbClient.fetch.mockImplementation(
			(endpoint: string) =>
				new Promise((resolve) => setTimeout(() => resolve(answer(endpoint)), 8000))
		);
		write(gone(40));
		vi.useFakeTimers();
		try {
			const run = new SeerrImportService().apply(FILE);
			await vi.advanceTimersByTimeAsync(45_000);

			// Five rounds of four are answered within 45 seconds, the sixth is cut off.
			expect((await run).requests).toMatchObject({ imported: 40, named: 20 });
		} finally {
			vi.useRealTimers();
		}
	});

	it('fills in on a later run what is missing, and nothing else', async () => {
		tmdbClient.isConfigured.mockResolvedValue(false);
		write([...gone(3), { id: 4, status: 5, tmdbId: 950, by: 2 }]);
		const service = new SeerrImportService();
		await service.apply(FILE);
		const retitle = (tmdbId: number, title: string) =>
			testDb.db.update(requests).set({ title }).where(eq(requests.tmdbId, tmdbId)).run();
		// A real title, and one that only looks like a placeholder.
		retitle(901, 'Named Meanwhile');
		retitle(902, 'TMDB 12');
		addMovie(950, { hasFile: true, monitored: true });
		tmdbClient.isConfigured.mockResolvedValue(true);
		const before = byTmdb(900);

		expect((await service.preview(FILE)).requests).toMatchObject({
			imported: 0,
			unnamedBefore: 2,
			namedBefore: 0
		});
		const report = await service.apply(FILE);

		expect(report.requests).toMatchObject({ imported: 0, unnamedBefore: 2, namedBefore: 2 });
		expect(byTmdb(900)).toEqual({
			...before,
			title: 'Gone Movie',
			posterPath: '/movie.jpg',
			year: 1999
		});
		expect(byTmdb(901).title).toBe('Named Meanwhile');
		expect(byTmdb(902).title).toBe('TMDB 12');
		// From the library, without asking TMDB.
		expect(byTmdb(950).title).toBe('Library Movie 950');
		expect(tmdbClient.fetch.mock.calls.map(([endpoint]) => endpoint)).toEqual(['/movie/900']);
		expect((await service.apply(FILE)).requests).toMatchObject({ unnamedBefore: 0 });
		expectNoEffects();
	});

	it('does not overwrite a title that changed while the run was planned', async () => {
		tmdbClient.isConfigured.mockResolvedValue(false);
		const earlier = { id: 1, status: 5, tmdbId: 900, by: 2 };
		write([earlier]);
		const service = new SeerrImportService();
		await service.apply(FILE);
		// A pending request makes the plan look at the library after it has read
		// the rows: first before the lookups, then again for the import itself.
		write([earlier, { id: 2, status: 1, tmdbId: 106, by: 2 }]);
		const requestService = getRequestService();
		const complete = requestService.evaluatePredicate.bind(requestService);
		let plans = 0;
		const spy = vi.spyOn(requestService, 'evaluatePredicate').mockImplementation((request) => {
			if (++plans === 2) {
				testDb.db
					.update(requests)
					.set({ title: 'Named Meanwhile' })
					.where(eq(requests.tmdbId, 900))
					.run();
			}
			return complete(request);
		});
		tmdbClient.isConfigured.mockResolvedValue(true);

		const report = await service.apply(FILE);
		spy.mockRestore();

		expect(report.requests).toMatchObject({ unnamedBefore: 1, namedBefore: 0 });
		expect(byTmdb(900).title).toBe('Named Meanwhile');
	});
});

describe('a series the library stores in another episode order', () => {
	/** TMDB's seasons 1 and 2 are the library's seasons 2 and 1. */
	const season = async (endpoint: string) => ({
		episodes: [{ id: endpoint.endsWith('/season/1') ? 11 : 22, episode_number: 1 }]
	});
	const ask = (status: number, seasonNumber: number): SeerrFixtureRequest => ({
		id: seasonNumber,
		status,
		tmdbId: 201,
		by: 2,
		type: 'tv',
		seasons: [seasonNumber],
		createdAt: `2024-03-01 10:00:0${seasonNumber}`
	});
	const unmonitor = (seasonNumber: number) =>
		testDb.db
			.update(seasons)
			.set({ monitored: false })
			.where(eq(seasons.id, `season-${seasonNumber}`))
			.run();
	const statusesOf = (report: { requests: { statuses: { to: string }[] } }) =>
		report.requests.statuses.map(({ to }) => to);

	/** Preview and import, which have to agree. */
	async function bothWays() {
		const service = new SeerrImportService();
		const preview = await service.preview(FILE);
		const applied = await service.apply(FILE);
		expect(applied.requests.statuses).toEqual(preview.requests.statuses);
		expect(applied.requests.skipped).toEqual(preview.requests.skipped);
		return preview;
	}

	beforeEach(() => {
		tmdbCache.invalidate();
		tmdbClient.fetch.mockImplementation(season);
		testDb.db
			.update(series)
			.set({ episodeOrdering: 'tmdb_group', episodeGroupId: 'group-1' })
			.run();
		for (const [stored, tmdbId] of [
			[1, 22],
			[2, 11]
		]) {
			testDb.db.update(episodes).set({ tmdbId }).where(eq(episodes.seasonNumber, stored)).run();
		}
	});

	it('keeps an approved request approved when the other number is monitored', async () => {
		unmonitor(1);
		write([ask(2, 1)]);

		expect(statusesOf(await bothWays())).toEqual(['approved']);
		expectNoEffects();
	});

	it('does not take the monitoring of the season with the same number', async () => {
		unmonitor(2);
		write([ask(2, 1)]);

		expect(statusesOf(await bothWays())).toEqual(['failed']);
	});

	it('is fulfilled when the files are there under the other number', async () => {
		unmonitor(2);
		write([ask(2, 2)]);

		expect(statusesOf(await bothWays())).toEqual(['fulfilled']);
	});

	it('leaves the open requests to a later run when TMDB cannot be asked', async () => {
		tmdbClient.fetch.mockRejectedValue(new Error('TMDB API Key not configured'));
		write([ask(2, 1), ask(1, 2), ask(5, 3)]);

		const report = await bothWays();

		expect(report.requests).toMatchObject({ imported: 1, skipped: { order_unknown: 2 } });
		expect(rows().map((row) => row.seasons)).toEqual([[3]]);

		tmdbClient.fetch.mockImplementation(season);
		const later = await new SeerrImportService().apply(FILE);
		expect(later.requests).toMatchObject({ imported: 2 });
		expect(rows()).toHaveLength(3);
	});

	it('does not wait for a TMDB that does not answer', async () => {
		tmdbClient.fetch.mockReturnValue(new Promise(() => {}));
		write([ask(2, 1), ask(1, 2)]);
		vi.useFakeTimers();
		try {
			const run = new SeerrImportService().preview(FILE);
			await vi.advanceTimersByTimeAsync(10_000);

			expect((await run).requests.skipped).toEqual({ order_unknown: 2 });
			expect(tmdbClient.fetch).toHaveBeenCalledTimes(1);
		} finally {
			vi.useRealTimers();
		}
	});
});
