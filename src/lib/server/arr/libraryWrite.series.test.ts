/**
 * Sonarr-compatible series add (POST /series), driven the way a real client
 * drives it and run through the real internal add route, so the season
 * selection is checked where it matters: in the seasons and episodes that
 * end up in the database, and in what the search on add finds monitored.
 * TMDB boundary mocked; database, validation schema and add orchestration real.
 */

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RequestEvent } from '@sveltejs/kit';

import {
	createTestDb,
	destroyTestDb,
	clearTestDb,
	type TestDatabase
} from '../../../test/db-helper.js';
import { createRequestEvent } from '../../../test/api-helper.js';
import { series, seasons, episodes, rootFolders, libraries } from '#lib/server/db/schema.js';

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

const libraryAddMock = vi.hoisted(() => ({
	fetchSeriesDetails: vi.fn(),
	fetchSeriesExternalIds: vi.fn(async () => ({ imdbId: 'tt0000222', tvdbId: 4242 })),
	validateRootFolder: vi.fn(async () => undefined),
	getAnimeSubtypeEnforcement: vi.fn(async () => false),
	getEffectiveScoringProfileId: vi.fn(async () => null),
	triggerSeriesSearch: vi.fn()
}));
vi.mock('#lib/server/library/LibraryAddService.js', () => libraryAddMock);

vi.mock('#lib/server/subtitles/services/LanguageProfileService.js', () => ({
	getLanguageProfileService: () => ({ getProfile: vi.fn(async () => null) })
}));

vi.mock('#lib/server/services/AlternateTitleService.js', () => ({
	fetchAndStoreSeriesAlternateTitles: vi.fn(async () => undefined)
}));

vi.mock('#lib/server/library/LibraryEntityService.js', () => ({
	getLibraryEntityService: () => ({
		resolveOwningLibraryForRootFolder: vi.fn(async () => ({ id: 'lib' }))
	})
}));

vi.mock('#lib/server/library/naming/NamingSettingsService.js', () => ({
	namingSettingsService: {
		getConfigSync: () => ({ seriesFolderFormat: '{title}', episodeFileFormat: '{title}' })
	}
}));

vi.mock('#lib/server/library/naming/NamingService.js', () => ({
	NamingService: class {
		generateSeriesFolderName() {
			return 'Test Show (2020)';
		}
	}
}));

vi.mock('#lib/server/library/naming/localization.js', () => ({
	extractLanguageCodes: vi.fn(() => []),
	resolveLocalizedTitles: vi.fn(async () => ({})),
	resolveLocalizedTitlesForFormats: vi.fn(async () => ({}))
}));

// Only reached with `streamNow`, which the arr layer never sends.
vi.mock('#lib/server/streaming/stream-placeholders.js', () => ({
	createEpisodePlaceholders: vi.fn()
}));

// No episode groups for this fixture, so the add uses default TMDB ordering.
const tmdbMock = vi.hoisted(() => ({
	tmdb: {
		findByExternalId: vi.fn(),
		getSeason: vi.fn(),
		getEpisodeGroups: vi.fn(async () => ({ results: [] })),
		getEpisodeGroup: vi.fn()
	}
}));
vi.mock('#lib/server/tmdb.js', () => tmdbMock);

const { addSeriesFromArr } = await import('./libraryWrite.js');
const { POST: addSeriesRoute } = await import('../../../routes/api/library/series/+server.js');
const { and, eq } = await import('drizzle-orm');

const TMDB_ID = 77;
const TVDB_ID = 4242;
const ROOT_FOLDER_PATH = '/shows';

const TMDB_SEASONS = [0, 1, 2, 3].map((seasonNumber) => ({
	season_number: seasonNumber,
	episode_count: 2,
	name: seasonNumber === 0 ? 'Specials' : `Season ${seasonNumber}`,
	air_date: '2020-01-01'
}));

function seasonEpisodes(seasonNumber: number) {
	return {
		episodes: [1, 2].map((n) => ({
			id: seasonNumber * 100 + n,
			season_number: seasonNumber,
			episode_number: n,
			name: `S${seasonNumber}E${n}`,
			overview: '',
			air_date: '2020-06-01',
			runtime: 42
		}))
	};
}

/**
 * Stands in for SvelteKit's `event.fetch`: hands the arr layer's internal
 * request to the real route handler.
 */
const internalFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
	const url = new URL(String(input), 'http://localhost');
	const method = init?.method ?? 'GET';
	if (method === 'POST' && url.pathname === '/api/library/series') {
		const event = createRequestEvent(new Request(url, init), {}, { auth: 'admin' });
		return addSeriesRoute(event as RequestEvent as Parameters<typeof addSeriesRoute>[0]);
	}
	throw new Error(`Unexpected internal request: ${method} ${url.pathname}`);
}) as typeof fetch;

/** What Seerr's addSeries() posts for a series that is not in the library yet. */
function seerrAddBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		tvdbId: TVDB_ID,
		title: 'Test Show',
		qualityProfileId: 1,
		languageProfileId: 1,
		seasons: [],
		tags: [],
		seasonFolder: true,
		monitored: true,
		monitorNewItems: 'all',
		rootFolderPath: ROOT_FOLDER_PATH,
		seriesType: 'standard',
		addOptions: { ignoreEpisodesWithFiles: true, searchForMissingEpisodes: true },
		...overrides
	};
}

/** Season number -> monitored, for every season row of the added series. */
function monitoredSeasons(): Record<number, boolean> {
	const rows = testDb.db.select().from(seasons).all();
	return Object.fromEntries(rows.map((row) => [row.seasonNumber, !!row.monitored]));
}

/**
 * Seasons of the monitored episodes without a file. The search on add
 * narrows this further (aired episodes, no specials); every episode of the
 * fixture has aired, so for the regular seasons it is the search scope.
 */
function seasonsWithWantedEpisodes(): number[] {
	const rows = testDb.db
		.select({ seasonNumber: episodes.seasonNumber })
		.from(episodes)
		.where(and(eq(episodes.monitored, true), eq(episodes.hasFile, false)))
		.all();
	return [...new Set(rows.map((row) => row.seasonNumber))].sort((a, b) => a - b);
}

let wantedSeasonsAtSearch: number[] | null = null;

afterAll(() => destroyTestDb(testDb));

beforeEach(() => {
	clearTestDb(testDb);
	testDb.db.delete(episodes).run();
	testDb.db.delete(seasons).run();
	testDb.db.delete(series).run();
	testDb.db.delete(libraries).run();
	testDb.db.delete(rootFolders).run();
	testDb.db
		.insert(rootFolders)
		.values({ id: 'rftv', name: 'Shows', path: ROOT_FOLDER_PATH, mediaType: 'tv' })
		.run();
	testDb.db
		.insert(libraries)
		.values({ id: 'lib', name: 'Shows', slug: 'shows', mediaType: 'tv' })
		.run();

	libraryAddMock.fetchSeriesDetails.mockReset().mockResolvedValue({
		name: 'Test Show',
		poster_path: '/p.jpg',
		first_air_date: '2020-01-01',
		original_language: 'en',
		original_name: 'Test Show',
		genres: [],
		overview: '',
		status: 'Returning Series',
		networks: [],
		origin_country: [],
		seasons: TMDB_SEASONS
	});
	// The search on add reads its scope from the database when it runs, so
	// record what is wanted at the moment the add triggers it.
	wantedSeasonsAtSearch = null;
	libraryAddMock.triggerSeriesSearch.mockReset().mockImplementation(async () => {
		wantedSeasonsAtSearch = seasonsWithWantedEpisodes();
		return { triggered: true };
	});
	tmdbMock.tmdb.findByExternalId.mockReset().mockResolvedValue({ tv_results: [{ id: TMDB_ID }] });
	tmdbMock.tmdb.getSeason
		.mockReset()
		.mockImplementation(async (_id: number, season: number) => seasonEpisodes(season));
});

describe('addSeriesFromArr season selection', () => {
	it('monitors exactly the requested season of a partial request and searches only it', async () => {
		const result = await addSeriesFromArr(
			internalFetch,
			seerrAddBody({
				seasons: [
					{ seasonNumber: 0, monitored: false },
					{ seasonNumber: 1, monitored: true },
					{ seasonNumber: 2, monitored: false },
					{ seasonNumber: 3, monitored: false }
				]
			})
		);

		expect(result.status).toBe(201);
		expect(monitoredSeasons()).toEqual({ 0: false, 1: true, 2: false, 3: false });
		expect(seasonsWithWantedEpisodes()).toEqual([1]);

		expect(libraryAddMock.triggerSeriesSearch).toHaveBeenCalledTimes(1);
		expect(wantedSeasonsAtSearch).toEqual([1]);

		// The client reads the created series back from the response.
		const body = result.body as { id: number; seasons: Array<Record<string, unknown>> };
		expect(body.id).toBeGreaterThan(0);
		expect(
			body.seasons
				.map((season) => ({ seasonNumber: season.seasonNumber, monitored: season.monitored }))
				.sort((a, b) => (a.seasonNumber as number) - (b.seasonNumber as number))
		).toEqual([
			{ seasonNumber: 0, monitored: false },
			{ seasonNumber: 1, monitored: true },
			{ seasonNumber: 2, monitored: false },
			{ seasonNumber: 3, monitored: false }
		]);
	});

	it('monitors several requested seasons and leaves the others alone', async () => {
		await addSeriesFromArr(
			internalFetch,
			seerrAddBody({
				seasons: [
					{ seasonNumber: 0, monitored: false },
					{ seasonNumber: 1, monitored: false },
					{ seasonNumber: 2, monitored: true },
					{ seasonNumber: 3, monitored: true }
				]
			})
		);

		expect(monitoredSeasons()).toEqual({ 0: false, 1: false, 2: true, 3: true });
		expect(wantedSeasonsAtSearch).toEqual([2, 3]);
	});

	it('monitors every regular season when all of them are requested', async () => {
		await addSeriesFromArr(
			internalFetch,
			seerrAddBody({
				seasons: [
					{ seasonNumber: 0, monitored: false },
					{ seasonNumber: 1, monitored: true },
					{ seasonNumber: 2, monitored: true },
					{ seasonNumber: 3, monitored: true }
				]
			})
		);

		expect(monitoredSeasons()).toEqual({ 0: false, 1: true, 2: true, 3: true });
		expect(wantedSeasonsAtSearch).toEqual([1, 2, 3]);
	});

	it('monitors nothing when the request lists seasons and marks none of them', async () => {
		await addSeriesFromArr(
			internalFetch,
			seerrAddBody({
				seasons: [
					{ seasonNumber: 1, monitored: false },
					{ seasonNumber: 2, monitored: false },
					{ seasonNumber: 3, monitored: false }
				]
			})
		);

		expect(monitoredSeasons()).toEqual({ 0: false, 1: false, 2: false, 3: false });
		expect(seasonsWithWantedEpisodes()).toEqual([]);
		// Nothing is wanted, so there is nothing to search for either.
		expect(libraryAddMock.triggerSeriesSearch).not.toHaveBeenCalled();
	});

	it('monitors the specials when the request marks season 0', async () => {
		await addSeriesFromArr(
			internalFetch,
			seerrAddBody({
				seasons: [
					{ seasonNumber: 0, monitored: true },
					{ seasonNumber: 1, monitored: true },
					{ seasonNumber: 2, monitored: false },
					{ seasonNumber: 3, monitored: false }
				]
			})
		);

		expect(monitoredSeasons()).toEqual({ 0: true, 1: true, 2: false, 3: false });
		const [row] = testDb.db.select().from(series).all();
		expect(row.monitorSpecials).toBe(true);
	});

	it('ignores season entries that are not a season number with a flag', async () => {
		await addSeriesFromArr(
			internalFetch,
			seerrAddBody({
				seasons: [
					null,
					'2',
					{ seasonNumber: '1', monitored: true },
					{ seasonNumber: -1, monitored: true },
					{ seasonNumber: 2, monitored: true },
					{ seasonNumber: 3 }
				]
			})
		);

		expect(monitoredSeasons()).toEqual({ 0: false, 1: false, 2: true, 3: false });
	});

	it('takes the last entry when a season is listed twice', async () => {
		await addSeriesFromArr(
			internalFetch,
			seerrAddBody({
				seasons: [
					{ seasonNumber: 1, monitored: true },
					{ seasonNumber: 2, monitored: true },
					{ seasonNumber: 2, monitored: false }
				]
			})
		);

		expect(monitoredSeasons()).toEqual({ 0: false, 1: true, 2: false, 3: false });
	});

	// Deliberately not real Sonarr's result: with `monitorNewItems: 'all'`
	// Sonarr would monitor seasons 2 and 3 as well, because a regular season
	// that is missing from the posted list counts as new there.
	it('leaves a season unmonitored that a partial list does not mention', async () => {
		await addSeriesFromArr(
			internalFetch,
			seerrAddBody({
				monitorNewItems: 'all',
				seasons: [{ seasonNumber: 1, monitored: true }]
			})
		);

		expect(monitoredSeasons()).toEqual({ 0: false, 1: true, 2: false, 3: false });
		expect(wantedSeasonsAtSearch).toEqual([1]);
	});

	describe('requests without a season selection keep monitoring every regular season', () => {
		const allRegularSeasons = { 0: false, 1: true, 2: true, 3: true };

		it('when `seasons` is absent', async () => {
			const body = seerrAddBody();
			delete body.seasons;

			const result = await addSeriesFromArr(internalFetch, body);

			expect(result.status).toBe(201);
			expect(monitoredSeasons()).toEqual(allRegularSeasons);
			expect(wantedSeasonsAtSearch).toEqual([1, 2, 3]);
		});

		it('when `seasons` is empty', async () => {
			await addSeriesFromArr(internalFetch, seerrAddBody({ seasons: [] }));

			expect(monitoredSeasons()).toEqual(allRegularSeasons);
		});

		it('when no entry of `seasons` is usable', async () => {
			await addSeriesFromArr(internalFetch, seerrAddBody({ seasons: [null, {}, 'x'] }));

			expect(monitoredSeasons()).toEqual(allRegularSeasons);
		});
	});

	describe('`addOptions.monitor` decides, as in real Sonarr, when the client sends one', () => {
		it('monitors all regular seasons for `all` although no season is marked', async () => {
			await addSeriesFromArr(
				internalFetch,
				seerrAddBody({
					seasons: [
						{ seasonNumber: 0, monitored: false },
						{ seasonNumber: 1, monitored: false },
						{ seasonNumber: 2, monitored: false },
						{ seasonNumber: 3, monitored: false }
					],
					addOptions: { monitor: 'all', searchForMissingEpisodes: true }
				})
			);

			expect(monitoredSeasons()).toEqual({ 0: false, 1: true, 2: true, 3: true });
		});

		it('monitors only the first season for `firstSeason` although every season is marked', async () => {
			await addSeriesFromArr(
				internalFetch,
				seerrAddBody({
					seasons: [
						{ seasonNumber: 1, monitored: true },
						{ seasonNumber: 2, monitored: true },
						{ seasonNumber: 3, monitored: true }
					],
					addOptions: { monitor: 'firstSeason', searchForMissingEpisodes: true }
				})
			);

			expect(monitoredSeasons()).toEqual({ 0: false, 1: true, 2: false, 3: false });
		});

		it('uses the season flags for `unknown` and `skip`, which carry no rule of their own', async () => {
			for (const monitor of ['unknown', 'skip']) {
				testDb.db.delete(episodes).run();
				testDb.db.delete(seasons).run();
				testDb.db.delete(series).run();

				await addSeriesFromArr(
					internalFetch,
					seerrAddBody({
						seasons: [
							{ seasonNumber: 1, monitored: false },
							{ seasonNumber: 2, monitored: true },
							{ seasonNumber: 3, monitored: false }
						],
						addOptions: { monitor, searchForMissingEpisodes: true }
					})
				);

				expect(monitoredSeasons(), monitor).toEqual({ 0: false, 1: false, 2: true, 3: false });
			}
		});
	});

	it('does not search on add unless the client asks for it', async () => {
		await addSeriesFromArr(
			internalFetch,
			seerrAddBody({
				seasons: [
					{ seasonNumber: 0, monitored: false },
					{ seasonNumber: 1, monitored: true },
					{ seasonNumber: 2, monitored: false },
					{ seasonNumber: 3, monitored: false }
				],
				addOptions: { ignoreEpisodesWithFiles: true, searchForMissingEpisodes: false }
			})
		);

		expect(monitoredSeasons()).toEqual({ 0: false, 1: true, 2: false, 3: false });
		expect(libraryAddMock.triggerSeriesSearch).not.toHaveBeenCalled();
	});
});
