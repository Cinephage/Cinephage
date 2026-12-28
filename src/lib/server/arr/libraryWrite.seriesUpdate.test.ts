/**
 * Sonarr-compatible series update (PUT /series), replayed the way Seerr
 * asks for a further season of a series that is already in the library.
 * The arr layer's internal requests go to the real route handlers (series,
 * season, episode batch) and into a real database; the mocks are those of
 * the series route's own test. The search that route starts when a series
 * turns monitored is recorded instead of run.
 */

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RequestEvent } from '@sveltejs/kit';
import { and, eq } from 'drizzle-orm';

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

vi.mock('#lib/server/tmdb.js', () => ({
	tmdb: {
		getTVShow: vi.fn().mockResolvedValue({ id: 77, name: 'Test Show', seasons: [] }),
		getSeason: vi.fn().mockResolvedValue({ episodes: [] })
	}
}));

vi.mock('#lib/server/subtitles/services/SubtitleImportService.js', () => ({
	searchSubtitlesForNewMedia: vi.fn().mockResolvedValue(undefined),
	searchSubtitlesForMediaBatch: vi.fn().mockResolvedValue(undefined)
}));

vi.mock('#lib/server/providers/tvmaze.js', () => ({
	lookupTvmazeShowId: vi.fn(),
	getTvmazeEpisodes: vi.fn()
}));

const { updateSeriesFromArr, monitorEpisodesFromArr } = await import('./libraryWrite.js');
const { buildSeriesLookup } = await import('./series.js');
const { buildEpisodesForSeries } = await import('./episodes.js');
const { PATCH: updateSeriesRoute } =
	await import('../../../routes/api/library/series/[id]/+server.js');
const { PATCH: updateSeasonRoute } =
	await import('../../../routes/api/library/seasons/[id]/+server.js');
const { PATCH: updateEpisodesRoute } =
	await import('../../../routes/api/library/episodes/batch/+server.js');
const { searchOnAdd } = await import('#lib/server/library/searchOnAdd.js');
const { EpisodeMonitoredSpecification } =
	await import('#lib/server/monitoring/specifications/MonitoredSpecification.js');

const SERIES_ID = 'series-existing';
const TVDB_ID = 4242;

/** Internal requests of the arr layer in the order they were made, as "METHOD path". */
let internalRequests: string[] = [];

/** Stands in for SvelteKit's `event.fetch`: hands the internal request to the real route handler. */
const internalFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
	const url = new URL(String(input), 'http://localhost');
	const method = init?.method ?? 'GET';
	internalRequests.push(`${method} ${url.pathname}`);

	const eventFor = (params: Record<string, string> = {}) =>
		createRequestEvent(new Request(url, init), params, { auth: 'admin' }) as RequestEvent;

	if (method === 'PATCH' && url.pathname === '/api/library/episodes/batch') {
		return updateEpisodesRoute(eventFor() as Parameters<typeof updateEpisodesRoute>[0]);
	}
	const seasonId = /^\/api\/library\/seasons\/([^/]+)$/.exec(url.pathname)?.[1];
	if (method === 'PATCH' && seasonId) {
		return updateSeasonRoute(eventFor({ id: seasonId }) as Parameters<typeof updateSeasonRoute>[0]);
	}
	const seriesId = /^\/api\/library\/series\/([^/]+)$/.exec(url.pathname)?.[1];
	if (method === 'PATCH' && seriesId) {
		return updateSeriesRoute(eventFor({ id: seriesId }) as Parameters<typeof updateSeriesRoute>[0]);
	}
	throw new Error(`Unexpected internal request: ${method} ${url.pathname}`);
}) as typeof fetch;

/** Internal fetch that answers requests under `pathPrefix` with an error and passes the rest on. */
function failingFetch(pathPrefix: string, status: number, error: string): typeof fetch {
	return (async (input: RequestInfo | URL, init?: RequestInit) => {
		if (String(input).startsWith(pathPrefix)) {
			return Response.json({ success: false, error }, { status });
		}
		return internalFetch(input, init);
	}) as typeof fetch;
}

/** Season number -> monitored, for every season row of the series. */
function monitoredSeasons(): Record<number, boolean> {
	const rows = testDb.db.select().from(seasons).all();
	return Object.fromEntries(rows.map((row) => [row.seasonNumber, !!row.monitored]));
}

/** Seasons of the monitored episodes without a file. */
function seasonsWithWantedEpisodes(): number[] {
	const rows = testDb.db
		.select({ seasonNumber: episodes.seasonNumber })
		.from(episodes)
		.where(and(eq(episodes.monitored, true), eq(episodes.hasFile, false)))
		.all();
	return [...new Set(rows.map((row) => row.seasonNumber))].sort((a, b) => a - b);
}

/** Season 1 is monitored and on disk, seasons 2 and 3 are neither. */
function seedLibrarySeries(): void {
	testDb.db
		.insert(rootFolders)
		.values({ id: 'rftv', name: 'Shows', path: '/shows', mediaType: 'tv' })
		.run();
	testDb.db
		.insert(libraries)
		.values({ id: 'lib', name: 'Shows', slug: 'shows', mediaType: 'tv' })
		.run();
	testDb.db
		.insert(series)
		.values({
			id: SERIES_ID,
			tmdbId: 77,
			tvdbId: TVDB_ID,
			title: 'Test Show',
			path: 'Test Show (2020)',
			rootFolderId: 'rftv',
			libraryId: 'lib',
			monitored: true
		})
		.run();
	for (const seasonNumber of [1, 2, 3]) {
		const inLibrary = seasonNumber === 1;
		testDb.db
			.insert(seasons)
			.values({
				id: `season-${seasonNumber}`,
				seriesId: SERIES_ID,
				seasonNumber,
				monitored: inLibrary
			})
			.run();
		testDb.db
			.insert(episodes)
			.values(
				[1, 2].map((episodeNumber) => ({
					id: `ep-${seasonNumber}-${episodeNumber}`,
					seriesId: SERIES_ID,
					seasonId: `season-${seasonNumber}`,
					seasonNumber,
					episodeNumber,
					airDate: '2020-06-01',
					monitored: inLibrary,
					hasFile: inLibrary
				}))
			)
			.run();
	}
}

/** The series resource a client holds after looking the series up. */
async function lookupExistingSeries() {
	const [found] = await buildSeriesLookup(`tvdb:${TVDB_ID}`);
	return found as Record<string, unknown> & {
		id: number;
		seasons: Array<{ seasonNumber: number; monitored: boolean }>;
	};
}

/**
 * Seerr's addSeries() for a series that is already in the library: PUT
 * the looked-up series with the requested seasons flagged, then monitor
 * the episodes of those seasons that are still unmonitored.
 */
async function seerrRequestsSeasons(requested: number[]) {
	const found = await lookupExistingSeries();
	const updated = await updateSeriesFromArr(internalFetch, found.id, {
		...found,
		monitored: true,
		seasons: found.seasons.map((season) =>
			requested.includes(season.seasonNumber) ? { ...season, monitored: true } : season
		)
	});

	const episodeList = await buildEpisodesForSeries({ seriesArrId: found.id, seriesId: SERIES_ID });
	const episodeIdsToMonitor = episodeList
		.filter((episode) => requested.includes(episode.seasonNumber as number) && !episode.monitored)
		.map((episode) => episode.id as number);
	if (episodeIdsToMonitor.length > 0) {
		await monitorEpisodesFromArr(internalFetch, episodeIdsToMonitor, true);
	}
	return updated;
}

/** Whether the scheduled searches treat the episode as monitored. */
async function isSearchedAutomatically(episodeId: string): Promise<boolean> {
	const [seriesRow] = testDb.db.select().from(series).where(eq(series.id, SERIES_ID)).all();
	const [episodeRow] = testDb.db.select().from(episodes).where(eq(episodes.id, episodeId)).all();
	const result = await new EpisodeMonitoredSpecification().isSatisfied({
		series: seriesRow,
		episode: episodeRow
	});
	return result.accepted;
}

function seriesIsMonitored(): boolean {
	const [seriesRow] = testDb.db.select().from(series).where(eq(series.id, SERIES_ID)).all();
	return !!seriesRow.monitored;
}

// The series route searches the missing episodes of a series that turns
// monitored. It reads its scope from the database when it runs, so record
// what is wanted at the moment the route starts it.
let wantedSeasonsAtMonitorSearch: number[] | null = null;
const searchOnMonitor = vi.spyOn(searchOnAdd, 'searchForMissingEpisodes');

afterAll(() => destroyTestDb(testDb));

beforeEach(() => {
	clearTestDb(testDb);
	testDb.db.delete(episodes).run();
	testDb.db.delete(seasons).run();
	testDb.db.delete(series).run();
	testDb.db.delete(libraries).run();
	testDb.db.delete(rootFolders).run();
	seedLibrarySeries();

	internalRequests = [];
	wantedSeasonsAtMonitorSearch = null;
	searchOnMonitor.mockReset().mockImplementation(async () => {
		wantedSeasonsAtMonitorSearch = seasonsWithWantedEpisodes();
		return { results: [], summary: { searched: 0, found: 0, grabbed: 0 } };
	});
});

describe('updateSeriesFromArr season selection', () => {
	it('monitors an additionally requested season so the scheduled searches pick it up', async () => {
		const result = await seerrRequestsSeasons([2]);

		expect(result.status).toBe(200);
		// An episode only counts as monitored when its season is, too.
		expect(await isSearchedAutomatically('ep-2-1')).toBe(true);
		expect(await isSearchedAutomatically('ep-3-1')).toBe(false);
		expect(monitoredSeasons()).toEqual({ 1: true, 2: true, 3: false });
		expect(seasonsWithWantedEpisodes()).toEqual([2]);

		const body = result.body as { seasons: Array<{ seasonNumber: number; monitored: boolean }> };
		expect(body.seasons.find((season) => season.seasonNumber === 2)?.monitored).toBe(true);
		// The series was monitored before, so its update starts no search.
		expect(searchOnMonitor).not.toHaveBeenCalled();
	});

	it('applies the season flags before the series, whose update starts a search', async () => {
		testDb.db.update(series).set({ monitored: false }).where(eq(series.id, SERIES_ID)).run();

		await seerrRequestsSeasons([2]);

		expect(seriesIsMonitored()).toBe(true);
		expect(searchOnMonitor).toHaveBeenCalledTimes(1);
		expect(searchOnMonitor).toHaveBeenCalledWith(SERIES_ID);
		expect(wantedSeasonsAtMonitorSearch).toEqual([2]);
	});

	it('leaves a season alone whose flag does not change', async () => {
		// One episode of the monitored season was unmonitored by hand.
		testDb.db.update(episodes).set({ monitored: false }).where(eq(episodes.id, 'ep-1-2')).run();
		const found = await lookupExistingSeries();

		const result = await updateSeriesFromArr(internalFetch, found.id, { ...found });

		expect(result.status).toBe(200);
		expect(internalRequests).toEqual([`PATCH /api/library/series/${SERIES_ID}`]);
		const [episodeRow] = testDb.db.select().from(episodes).where(eq(episodes.id, 'ep-1-2')).all();
		expect(episodeRow.monitored).toBe(false);
	});

	it('unmonitors a season and its episodes when the flag is cleared', async () => {
		const found = await lookupExistingSeries();

		await updateSeriesFromArr(internalFetch, found.id, {
			...found,
			seasons: found.seasons.map((season) => ({ ...season, monitored: false }))
		});

		expect(monitoredSeasons()).toEqual({ 1: false, 2: false, 3: false });
		const monitoredEpisodes = testDb.db
			.select()
			.from(episodes)
			.where(eq(episodes.monitored, true))
			.all();
		expect(monitoredEpisodes).toEqual([]);
	});

	it('ignores flags for seasons the series does not have', async () => {
		const found = await lookupExistingSeries();

		const result = await updateSeriesFromArr(internalFetch, found.id, {
			...found,
			seasons: [...found.seasons, { seasonNumber: 9, monitored: true }]
		});

		expect(result.status).toBe(200);
		expect(monitoredSeasons()).toEqual({ 1: true, 2: false, 3: false });
	});

	describe('an update that carries nothing but season flags', () => {
		it('is applied without asking the series route, which has nothing to update', async () => {
			const found = await lookupExistingSeries();

			const result = await updateSeriesFromArr(internalFetch, found.id, {
				id: found.id,
				seasons: [{ seasonNumber: 3, monitored: true }]
			});

			expect(result.status).toBe(200);
			expect(internalRequests).toEqual(['PATCH /api/library/seasons/season-3']);
			expect(monitoredSeasons()).toEqual({ 1: true, 2: false, 3: true });
		});

		it('would be rejected by the series route, as an update without any field is', async () => {
			const found = await lookupExistingSeries();

			const result = await updateSeriesFromArr(internalFetch, found.id, { id: found.id });

			expect(result).toEqual({
				ok: false,
				status: 400,
				body: { message: 'No valid fields to update' }
			});
		});
	});

	it('reports a season that could not be updated and leaves the series as it was', async () => {
		const found = await lookupExistingSeries();

		const result = await updateSeriesFromArr(
			failingFetch('/api/library/seasons/', 404, 'Season not found'),
			found.id,
			{
				...found,
				monitored: false,
				seasons: found.seasons.map((season) => ({ ...season, monitored: true }))
			}
		);

		expect(result).toEqual({ ok: false, status: 404, body: { message: 'Season not found' } });
		expect(internalRequests).toEqual([]);
		expect(seriesIsMonitored()).toBe(true);
	});

	// The internal routes offer no transaction. The client sees the error
	// and a retry of the same request converges.
	it('keeps the season flags it applied when the series update fails afterwards', async () => {
		const found = await lookupExistingSeries();

		const result = await updateSeriesFromArr(
			failingFetch('/api/library/series/', 500, 'Failed to update series'),
			found.id,
			{
				...found,
				seasons: found.seasons.map((season) => ({ ...season, monitored: true }))
			}
		);

		expect(result.status).toBe(500);
		expect(monitoredSeasons()).toEqual({ 1: true, 2: true, 3: true });
	});

	it('still updates only the series when the body has no seasons', async () => {
		const found = await lookupExistingSeries();

		const result = await updateSeriesFromArr(internalFetch, found.id, { monitored: false });

		expect(result.status).toBe(200);
		expect(internalRequests).toEqual([`PATCH /api/library/series/${SERIES_ID}`]);
		expect(seriesIsMonitored()).toBe(false);
		expect(monitoredSeasons()).toEqual({ 1: true, 2: false, 3: false });
	});
});

describe('monitorEpisodesFromArr', () => {
	const episodeFlags = () =>
		Object.fromEntries(
			testDb.db
				.select()
				.from(episodes)
				.where(eq(episodes.seasonId, 'season-2'))
				.all()
				.map((row) => [row.id, !!row.monitored])
		);

	async function setMonitored(monitored: boolean, episodeNumber = 1, fetchFn = internalFetch) {
		const list = await buildEpisodesForSeries({ seriesId: SERIES_ID, seasonNumber: 2 });
		const { id } = list.find((episode) => episode.episodeNumber === episodeNumber)!;
		return monitorEpisodesFromArr(fetchFn, [id as number], monitored);
	}

	it('turns the unmonitored season on with the episode, and nothing else in it', async () => {
		expect((await setMonitored(true)).status).toBe(200);

		expect(await isSearchedAutomatically('ep-2-1')).toBe(true);
		expect(episodeFlags()).toEqual({ 'ep-2-1': true, 'ep-2-2': false });
		expect(monitoredSeasons()).toEqual({ 1: true, 2: true, 3: false });
	});

	it('does not wake another episode that still has its flag', async () => {
		testDb.db.update(episodes).set({ monitored: true }).where(eq(episodes.id, 'ep-2-2')).run();
		expect(await isSearchedAutomatically('ep-2-2')).toBe(false);

		expect((await setMonitored(true)).status).toBe(200);

		expect(await isSearchedAutomatically('ep-2-1')).toBe(true);
		expect(await isSearchedAutomatically('ep-2-2')).toBe(false);
	});

	it('keeps the flags of a season that is on already', async () => {
		testDb.db.update(seasons).set({ monitored: true }).where(eq(seasons.id, 'season-2')).run();
		testDb.db.update(episodes).set({ monitored: true }).where(eq(episodes.id, 'ep-2-2')).run();
		await setMonitored(true);
		expect(episodeFlags()).toEqual({ 'ep-2-1': true, 'ep-2-2': true });
	});

	it('leaves the season alone when an episode is unmonitored', async () => {
		await setMonitored(false);

		expect(internalRequests).toEqual(['PATCH /api/library/episodes/batch']);
		expect(monitoredSeasons()).toEqual({ 1: true, 2: false, 3: false });
	});

	const reportedSeason2 = async () =>
		(await lookupExistingSeries()).seasons.find((season) => season.seasonNumber === 2)!.monitored;

	it.each([1, 2])('lets a later request for the season add to episode %i of it', async (number) => {
		await setMonitored(true, number);
		expect(await reportedSeason2()).toBe(false);

		// A client that only changes something else sends the flags back as they are.
		const found = await lookupExistingSeries();
		await updateSeriesFromArr(internalFetch, found.id, { ...found });
		expect(Object.values(episodeFlags()).filter(Boolean)).toHaveLength(1);
		expect(await isSearchedAutomatically(`ep-2-${number}`)).toBe(true);

		await updateSeriesFromArr(internalFetch, found.id, {
			seasons: [{ seasonNumber: 2, monitored: true }]
		});
		expect(await isSearchedAutomatically('ep-2-1')).toBe(true);
		expect(await isSearchedAutomatically('ep-2-2')).toBe(true);
		expect(await reportedSeason2()).toBe(true);

		// From here on it is a season like any other: a single episode turned
		// off by hand does not count as a season that is off.
		await setMonitored(false, number);
		expect(await reportedSeason2()).toBe(true);
	});

	it('reports the season as on once every episode was asked for', async () => {
		await setMonitored(true, 1);
		await setMonitored(true, 2);
		expect(await reportedSeason2()).toBe(true);
	});

	it('keeps both episodes of two requests at the same moment', async () => {
		await Promise.all([setMonitored(true, 1), setMonitored(true, 2)]);
		expect(episodeFlags()).toEqual({ 'ep-2-1': true, 'ep-2-2': true });
		expect(monitoredSeasons()).toEqual({ 1: true, 2: true, 3: false });
	});

	it('reports episodes that could not be unmonitored', async () => {
		const failing = failingFetch('/api/library/episodes/', 500, 'Failed to batch update episodes');
		expect(await setMonitored(false, 1, failing)).toMatchObject({ ok: false, status: 500 });
	});
});
