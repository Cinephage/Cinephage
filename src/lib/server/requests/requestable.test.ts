/**
 * Which titles in the library still offer a viewer the request action, and
 * which seasons count as complete or already monitored. Real database; only
 * the blocked-media service is mocked.
 */

import { describe, it, expect, afterAll, beforeEach, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import {
	createTestDb,
	destroyTestDb,
	clearTestDb,
	type TestDatabase
} from '../../../test/db-helper';
import {
	requests,
	settings,
	user,
	userRequestSettings,
	movies,
	series,
	seasons,
	episodes
} from '#lib/server/db/schema.js';
import { createTestUser } from '../../../test/fixtures/auth.js';

const testDb: TestDatabase = createTestDb();

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	}
}));

const isBlocked = vi.hoisted(() => vi.fn(async () => false));
vi.mock('#lib/server/blocked-media/service.js', () => ({
	blockedMediaService: { isBlocked }
}));

vi.mock('#lib/server/tmdb.js', () => ({
	tmdb: {
		getTVShow: vi.fn(async () => ({ seasons: [{ season_number: 1 }, { season_number: 2 }] })),
		// One episode per season, with the id the season rows carry.
		getSeason: vi.fn(async (_tmdbId: number, season: number) => ({
			episodes: season <= 2 ? [{ id: season, episode_number: 1 }] : []
		}))
	}
}));

const { canRequestFromLibrary, getSeriesLibraryState } = await import('./requestable.js');
const { getRequestSettingsService } = await import('./RequestSettingsService.js');
const { getUserRequestSettingsService } = await import('./UserRequestSettingsService.js');

const viewer = { id: 'viewer', role: 'user' };

const show = {
	mediaType: 'series' as const,
	tmdbId: 77,
	seasons: [0, 1, 2].map((season_number) => ({ season_number, episode_count: 2 }))
};

afterAll(() => destroyTestDb(testDb));

beforeEach(() => {
	clearTestDb(testDb);
	testDb.db.delete(requests).run();
	testDb.db.delete(userRequestSettings).run();
	testDb.db.delete(settings).run();
	testDb.db.delete(user).run();
	testDb.db.delete(movies).run();
	testDb.db.delete(series).run();
	getRequestSettingsService().invalidateCache();
	isBlocked.mockResolvedValue(false);
	testDb.db
		.insert(user)
		.values(createTestUser({ id: 'viewer', username: 'viewer', email: 'v@test.local' }))
		.run();
});

function insertMovie(flags: { hasFile: boolean; monitored: boolean }) {
	testDb.db
		.insert(movies)
		.values({ tmdbId: 42, title: 'Test Movie', path: 'Test Movie', ...flags })
		.run();
}

/** Season 1 complete; season 2 as given, with one episode missing a file. */
function insertSeries(second: { seasonMonitored: boolean; episodeMonitored: boolean }) {
	testDb.db
		.insert(series)
		.values({ id: 's-1', tmdbId: 77, title: 'Test Show', path: 'Test Show', monitored: true })
		.run();
	for (const season of [1, 2]) {
		testDb.db
			.insert(seasons)
			.values({
				id: `season-${season}`,
				seriesId: 's-1',
				seasonNumber: season,
				monitored: season === 1 || second.seasonMonitored
			})
			.run();
		testDb.db
			.insert(episodes)
			.values({
				seriesId: 's-1',
				seasonId: `season-${season}`,
				tmdbId: season,
				seasonNumber: season,
				episodeNumber: 1,
				monitored: season === 1 || second.episodeMonitored,
				hasFile: season === 1
			})
			.run();
	}
}

function insertRequest(values: Partial<typeof requests.$inferInsert>) {
	testDb.db
		.insert(requests)
		.values({
			mediaType: 'series',
			tmdbId: 77,
			title: 'Test Show',
			status: 'pending',
			requestedBy: 'viewer',
			...values
		})
		.run();
}

describe('getSeriesLibraryState', () => {
	it('counts a season as monitored only when its missing episodes are', async () => {
		// The season flag alone does not make the scheduled searches want it.
		insertSeries({ seasonMonitored: true, episodeMonitored: false });
		const state = await getSeriesLibraryState(77);
		expect([...state.completeSeasons]).toEqual([1]);
		expect([...state.monitoredSeasons]).toEqual([]);
	});

	it('counts nothing as monitored in an unmonitored series', async () => {
		insertSeries({ seasonMonitored: true, episodeMonitored: true });
		testDb.db.update(series).set({ monitored: false }).run();
		const state = await getSeriesLibraryState(77);
		expect([...state.monitoredSeasons]).toEqual([]);
		expect([...state.monitoredEpisodes]).toEqual([]);
	});
});

describe('a series stored in another episode order', () => {
	/** Stored as one season; TMDB calls the second episode S2E1. */
	function insertRenumbered() {
		insertSeries({ seasonMonitored: false, episodeMonitored: false });
		testDb.db
			.update(series)
			.set({ episodeOrdering: 'tmdb_group', episodeGroupId: 'group-1' })
			.run();
		testDb.db
			.update(episodes)
			.set({ seasonNumber: 1, episodeNumber: 2 })
			.where(eq(episodes.tmdbId, 2))
			.run();
	}

	it('is described in the numbering requests use', async () => {
		insertRenumbered();
		const state = await getSeriesLibraryState(77);
		expect([...state.availableEpisodes]).toEqual(['1x1']);
		expect([...state.completeSeasons]).toEqual([1]);
		expect([...state.listedSeasons].sort()).toEqual([1, 2]);
		expect(state.defaultOrdering).toBe(false);
	});

	it('does not offer a season nothing is matched to', async () => {
		insertRenumbered();
		expect(await canRequestFromLibrary(viewer, show)).toBe(true);

		const unmatched = {
			...show,
			seasons: [1, 3].map((season_number) => ({ season_number, episode_count: 2 }))
		};
		expect(await canRequestFromLibrary(viewer, unmatched)).toBe(false);
	});
});

describe('canRequestFromLibrary', () => {
	it('offers an unmonitored movie without a file, and no other movie', async () => {
		const movie = { mediaType: 'movie' as const, tmdbId: 42 };
		expect(await canRequestFromLibrary(viewer, movie)).toBe(false);

		insertMovie({ hasFile: false, monitored: false });
		expect(await canRequestFromLibrary(viewer, movie)).toBe(true);

		testDb.db.update(movies).set({ monitored: true }).run();
		expect(await canRequestFromLibrary(viewer, movie)).toBe(false);

		testDb.db.update(movies).set({ monitored: false, hasFile: true }).run();
		expect(await canRequestFromLibrary(viewer, movie)).toBe(false);
	});

	it('does not offer a movie with an open request', async () => {
		insertMovie({ hasFile: false, monitored: false });
		insertRequest({ mediaType: 'movie', tmdbId: 42 });
		expect(await canRequestFromLibrary(viewer, { mediaType: 'movie', tmdbId: 42 })).toBe(false);
	});

	it('offers a series while a regular season is left to request', async () => {
		insertSeries({ seasonMonitored: false, episodeMonitored: false });
		expect(await canRequestFromLibrary(viewer, show)).toBe(true);

		// Season 2 requested: only the complete season 1 and the specials remain.
		insertRequest({ seasons: [2], episodes: [] });
		expect(await canRequestFromLibrary(viewer, show)).toBe(false);
	});

	it('does not offer a series whose remaining episodes are all asked for', async () => {
		insertSeries({ seasonMonitored: false, episodeMonitored: false });
		insertRequest({
			seasons: [],
			episodes: [{ seasonNumber: 2, episodeNumber: 1 }]
		});

		// Season 2 counts two episodes; one is still open.
		expect(await canRequestFromLibrary(viewer, show)).toBe(true);

		insertRequest({ seasons: [], episodes: [{ seasonNumber: 2, episodeNumber: 2 }] });
		expect(await canRequestFromLibrary(viewer, show)).toBe(false);
	});

	it('offers a season the library has no rows for yet', async () => {
		insertSeries({ seasonMonitored: true, episodeMonitored: true });
		const longer = { ...show, seasons: [...show.seasons, { season_number: 3, episode_count: 2 }] };
		expect(await canRequestFromLibrary(viewer, longer)).toBe(true);

		// Without an episode the source counts, the request would be refused.
		longer.seasons.at(-1)!.episode_count = 0;
		expect(await canRequestFromLibrary(viewer, longer)).toBe(false);
	});

	it('hides the action instead of failing the page when the check fails', async () => {
		insertSeries({ seasonMonitored: false, episodeMonitored: false });
		isBlocked.mockRejectedValueOnce(new Error('database is locked'));
		expect(await canRequestFromLibrary(viewer, show)).toBe(false);
	});

	it('does not offer a series that is complete or monitored throughout', async () => {
		insertSeries({ seasonMonitored: true, episodeMonitored: true });
		expect(await canRequestFromLibrary(viewer, show)).toBe(false);
	});

	it('does not offer a series outside the library', async () => {
		expect(await canRequestFromLibrary(viewer, show)).toBe(false);
	});

	it('offers nothing to admins, or when the request would be refused anyway', async () => {
		insertSeries({ seasonMonitored: false, episodeMonitored: false });
		expect(await canRequestFromLibrary({ id: 'admin', role: 'admin' }, show)).toBe(false);
		expect(await canRequestFromLibrary(null, show)).toBe(false);

		isBlocked.mockResolvedValueOnce(true);
		expect(await canRequestFromLibrary(viewer, show)).toBe(false);

		await getUserRequestSettingsService().updateUserRequestSettings('viewer', {
			requestsDisabled: true
		});
		expect(await canRequestFromLibrary(viewer, show)).toBe(false);

		await getUserRequestSettingsService().updateUserRequestSettings('viewer', {
			requestsDisabled: false
		});
		await getRequestSettingsService().saveRequestSettings({ requestsEnabled: false });
		expect(await canRequestFromLibrary(viewer, show)).toBe(false);
	});
});
