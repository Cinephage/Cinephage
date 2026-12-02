import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createTestDb, type TestDatabase } from '../../../test/db-helper.js';
import { series, episodes } from '#lib/server/db/schema.js';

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

vi.mock('#lib/server/tmdb.js', () => ({ tmdb: {} }));

const { buildSonarrCalendar } = await import('./calendar.js');
const { buildSeries } = await import('./series.js');

const RANGE = {
	start: new Date('2026-01-01'),
	end: new Date('2026-01-31'),
	unmonitored: false
};

beforeEach(() => {
	testDb.db.delete(episodes).run();
	testDb.db.delete(series).run();

	for (const n of [1, 2]) {
		testDb.db
			.insert(series)
			.values({ id: `series-${n}`, tmdbId: n, title: `Show ${n}`, path: `show-${n}` })
			.run();
		testDb.db
			.insert(episodes)
			.values({
				seriesId: `series-${n}`,
				seasonNumber: 1,
				episodeNumber: 1,
				airDate: `2026-01-1${n}`,
				monitored: true
			})
			.run();
	}
});

describe('buildSonarrCalendar', () => {
	it('omits series by default', async () => {
		const result = await buildSonarrCalendar(RANGE);

		expect(result).toHaveLength(2);
		for (const episode of result) expect(episode).not.toHaveProperty('series');
	});

	it('attaches the matching series resource when includeSeries is set', async () => {
		const result = await buildSonarrCalendar({ ...RANGE, includeSeries: true });

		const allSeries = await buildSeries();
		expect(result).toHaveLength(2);
		for (const episode of result) {
			expect(episode.series).toEqual(allSeries.find((s) => s.id === episode.seriesId));
		}
		expect(result.map((e) => (e.series as { title: string }).title).sort()).toEqual([
			'Show 1',
			'Show 2'
		]);
	});
});
