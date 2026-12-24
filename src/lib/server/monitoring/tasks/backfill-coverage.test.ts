/**
 * The backfills take a limited number of items per run. Items that nothing can
 * be found for stay in the selection, and must not keep the others out of it.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestDb, clearTestDb, type TestDatabase } from '../../../../test/db-helper';
import { movies, series } from '#lib/server/db/schema.js';

const testDb: TestDatabase = createTestDb();
const { getSeriesSchedule, refreshMovie } = vi.hoisted(() => ({
	getSeriesSchedule: vi.fn(async (_tvdbId: number) => null),
	refreshMovie: vi.fn(async (_movie: { tmdbId: number }) => ({ written: 0 }))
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
vi.mock('#lib/server/providers/tvdb.js', () => ({
	tvdbClient: { isConfigured: async () => true, getSeriesSchedule },
	timezoneForCountry: () => null
}));
vi.mock('#lib/server/availability/AvailabilityService.js', () => ({
	getAvailabilityService: () => ({ refreshMovie })
}));

const { executeSeriesAirtimeBackfillTask } = await import('./SeriesAirtimeBackfillTask');
const { executeReleaseEventBackfillTask } = await import('./ReleaseEventBackfillTask');

const ids = Array.from({ length: 10 }, (_, index) => index + 1);
const RUNS = 40;

describe('backfills with more items than one run takes', () => {
	beforeEach(() => clearTestDb(testDb));

	it('get to every series, even when the first ones have no air time', async () => {
		testDb.db
			.insert(series)
			.values(ids.map((id) => ({ tmdbId: id, tvdbId: id, title: `S${id}`, path: `S${id}` })))
			.run();

		for (let run = 0; run < RUNS; run++) {
			await executeSeriesAirtimeBackfillTask(null, { limit: 5, paceMs: 0 });
		}

		expect(getSeriesSchedule).toHaveBeenCalledTimes(RUNS * 5);
		expect(new Set(getSeriesSchedule.mock.calls.map(([id]) => id))).toEqual(new Set(ids));
	});

	it('get to every movie, even when the first ones have no release date', async () => {
		testDb.db
			.insert(movies)
			.values(ids.map((id) => ({ tmdbId: id, title: `M${id}`, path: `M${id}` })))
			.run();

		for (let run = 0; run < RUNS; run++) {
			await executeReleaseEventBackfillTask(null, { limit: 5, paceMs: 0 });
		}

		expect(refreshMovie).toHaveBeenCalledTimes(RUNS * 5);
		expect(new Set(refreshMovie.mock.calls.map(([movie]) => movie.tmdbId))).toEqual(new Set(ids));
	});
});
