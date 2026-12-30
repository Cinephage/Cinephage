import { afterAll, expect, it, vi } from 'vitest';
import { createTestDb, destroyTestDb, type TestDatabase } from '../../../../test/db-helper';
import { episodes, seasons, series } from '#lib/server/db/schema.js';
import { EpisodeMonitoredSpecification } from '#lib/server/monitoring/specifications/MonitoredSpecification.js';

const testDb: TestDatabase = createTestDb();
vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	}
}));

const { db } = await import('#lib/server/db/index.js');
const { findUnmonitoredEpisodes } = await import('./unmonitored-episodes.js');

afterAll(() => destroyTestDb(testDb));

it('gives the answer of the specification and reads each season once', async () => {
	db.insert(series)
		.values([
			{ id: 'on', tmdbId: 1, title: 'Test Show', path: 'Test Show', monitored: true },
			{ id: 'off', tmdbId: 2, title: 'Test Show 2', path: 'Test Show 2', monitored: false }
		])
		.run();
	db.insert(seasons)
		.values([
			{ id: 'on-1', seriesId: 'on', seasonNumber: 1, monitored: true },
			{ id: 'on-2', seriesId: 'on', seasonNumber: 2, monitored: false },
			{ id: 'off-1', seriesId: 'off', seasonNumber: 1, monitored: true }
		])
		.run();
	const add = (id: string, seriesId: string, seasonId: string | null, monitored = true) =>
		db
			.insert(episodes)
			.values({
				id,
				seriesId,
				seasonId,
				seasonNumber: 1,
				episodeNumber: db.select().from(episodes).all().length + 1,
				monitored
			})
			.run();
	add('episode off', 'on', 'on-1', false);
	add('wanted', 'on', 'on-1');
	add('wanted too', 'on', 'on-1');
	add('season off', 'on', 'on-2');
	add('season off too', 'on', 'on-2');
	add('no season', 'on', null);
	add('no season either', 'on', null);
	add('series off', 'off', 'off-1');

	const rows = await db.query.episodes.findMany({ with: { series: true } });
	const specification = new EpisodeMonitoredSpecification();
	const rejected: string[] = [];
	for (const { series: show, ...episode } of rows) {
		const { accepted } = await specification.isSatisfied({ series: show, episode });
		if (!accepted) rejected.push(episode.id);
	}
	expect(rejected).toHaveLength(6);

	const seasonLookup = vi.spyOn(db.query.seasons, 'findFirst');
	const unmonitored = await findUnmonitoredEpisodes(rows.map((row) => row.id));
	expect([...unmonitored].sort()).toEqual(rejected.sort());
	expect(seasonLookup).toHaveBeenCalledTimes(2);
});
