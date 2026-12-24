import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { createTestDb, destroyTestDb, type TestDatabase } from '../../../test/db-helper.js';
import { episodes, seasons, series } from '#lib/server/db/schema.js';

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

const { refreshEpisodeCounts } = await import('./episode-counts.js');

const AIRED = '2020-01-01';
const LATER = '2999-01-01';

function season(seasonNumber: number, list: [airDate: string | null, hasFile: boolean][]) {
	testDb.db
		.insert(seasons)
		.values({ id: `s${seasonNumber}`, seriesId: 'show', seasonNumber, episodeCount: list.length })
		.run();
	testDb.db
		.insert(episodes)
		.values(
			list.map(([airDate, hasFile], i) => ({
				seriesId: 'show',
				seasonId: `s${seasonNumber}`,
				seasonNumber,
				episodeNumber: i + 1,
				airDate,
				hasFile
			}))
		)
		.run();
}
const seasonCounts = () =>
	Object.fromEntries(
		testDb.db
			.select()
			.from(seasons)
			.all()
			.map((row) => [row.id, [row.episodeFileCount, row.episodeCount]])
	);

describe('refreshEpisodeCounts', () => {
	afterAll(() => destroyTestDb(testDb));
	beforeEach(() => {
		testDb.sqlite.exec('DELETE FROM episodes; DELETE FROM seasons; DELETE FROM series');
		testDb.db.insert(series).values({ id: 'show', tmdbId: 1, title: 'Show', path: 'Show' }).run();
	});

	it('counts what has aired, and files that came before their air date', async () => {
		season(1, [
			[AIRED, true],
			[AIRED, false],
			[LATER, true],
			[LATER, false],
			[null, true],
			[null, false]
		]);

		expect(await refreshEpisodeCounts('show')).toEqual({ episodeCount: 4, episodeFileCount: 3 });
		expect(seasonCounts()).toEqual({ s1: [3, 4] });
		expect(testDb.db.select().from(series).get()).toMatchObject({
			episodeCount: 4,
			episodeFileCount: 3
		});
	});

	it('counts specials for their season, and for a series that monitors them', async () => {
		season(0, [[AIRED, true]]);
		season(1, [[AIRED, true]]);
		testDb.db.update(series).set({ monitorSpecials: false }).run();

		expect((await refreshEpisodeCounts('show')).episodeCount).toBe(1);
		expect(seasonCounts()).toEqual({ s0: [1, 1], s1: [1, 1] });

		testDb.db.update(series).set({ monitorSpecials: true }).run();
		expect((await refreshEpisodeCounts('show')).episodeCount).toBe(2);
	});

	it('forgets deleted files, also in a season that has not started', async () => {
		season(1, [[AIRED, true]]);
		season(2, [
			[LATER, true],
			[LATER, false]
		]);
		await refreshEpisodeCounts('show');
		expect(seasonCounts()).toEqual({ s1: [1, 1], s2: [1, 1] });

		testDb.db.update(episodes).set({ hasFile: false }).where(eq(episodes.seriesId, 'show')).run();
		testDb.db.update(seasons).set({ episodeCount: 8 }).where(eq(seasons.id, 's2')).run();
		await refreshEpisodeCounts('show');
		expect(seasonCounts()).toEqual({ s1: [0, 1], s2: [0, 8] });
	});
});
