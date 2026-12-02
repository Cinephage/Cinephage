import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createTestDb, type TestDatabase } from '../../../test/db-helper.js';
import {
	series,
	seasons,
	episodes,
	episodeFiles,
	alternateTitles,
	rootFolders,
	scoringProfiles
} from '#lib/server/db/schema.js';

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

const { buildSonarrCalendar } = await import('./calendar.js');
const { buildSeries } = await import('./series.js');

const ROOT_FOLDER_ID = 'root-1';
const PROFILE_ID = 'profile-1';

beforeEach(() => {
	testDb.db.delete(episodeFiles).run();
	testDb.db.delete(episodes).run();
	testDb.db.delete(seasons).run();
	testDb.db.delete(alternateTitles).run();
	testDb.db.delete(series).run();
	testDb.db.delete(rootFolders).run();
	testDb.db.delete(scoringProfiles).run();

	testDb.db
		.insert(rootFolders)
		.values({ id: ROOT_FOLDER_ID, name: 'TV', path: '/tv', mediaType: 'tv' })
		.run();
	testDb.db.insert(scoringProfiles).values({ id: PROFILE_ID, name: 'HD' }).run();
});

describe('buildSonarrCalendar', () => {
	function seedTwoSeries() {
		testDb.db
			.insert(series)
			.values([
				{
					id: 'series-1',
					tmdbId: 1001,
					title: 'Show One',
					path: '/tv/show-one',
					rootFolderId: ROOT_FOLDER_ID,
					scoringProfileId: PROFILE_ID,
					posterPath: '/poster-one.jpg',
					status: 'Continuing',
					monitored: true,
					year: 2025
				},
				{
					id: 'series-2',
					tmdbId: 1002,
					title: 'Show Two',
					path: '/tv/show-two',
					rootFolderId: ROOT_FOLDER_ID,
					scoringProfileId: PROFILE_ID,
					posterPath: '/poster-two.jpg',
					status: 'Continuing',
					monitored: true,
					year: 2026
				}
			])
			.run();

		testDb.db
			.insert(episodes)
			.values([
				{
					id: 'ep-1',
					seriesId: 'series-1',
					seasonNumber: 1,
					episodeNumber: 1,
					title: 'S1E1',
					airDate: '2026-05-10',
					monitored: true
				},
				{
					id: 'ep-2',
					seriesId: 'series-2',
					seasonNumber: 1,
					episodeNumber: 2,
					title: 'S1E2',
					airDate: '2026-05-12',
					monitored: true
				},
				{
					id: 'ep-unmonitored',
					seriesId: 'series-1',
					seasonNumber: 1,
					episodeNumber: 3,
					title: 'Unmonitored Ep',
					airDate: '2026-05-13',
					monitored: false
				},
				{
					id: 'ep-outside',
					seriesId: 'series-2',
					seasonNumber: 1,
					episodeNumber: 4,
					title: 'Outside Range',
					airDate: '2026-06-01',
					monitored: true
				}
			])
			.run();
	}

	it('omits nested series by default and when includeSeries is false', async () => {
		seedTwoSeries();

		const defaultResult = await buildSonarrCalendar({
			start: new Date('2026-05-01'),
			end: new Date('2026-05-31'),
			unmonitored: false
		});
		expect(defaultResult).toHaveLength(2);
		for (const ep of defaultResult) {
			expect(ep).not.toHaveProperty('series');
		}

		const falseResult = await buildSonarrCalendar({
			start: new Date('2026-05-01'),
			end: new Date('2026-05-31'),
			unmonitored: false,
			includeSeries: false
		});
		expect(falseResult).toHaveLength(2);
		for (const ep of falseResult) {
			expect(ep).not.toHaveProperty('series');
		}
	});

	it('attaches the matching series resource to each episode when includeSeries is true', async () => {
		seedTwoSeries();

		const expectedSeries = await buildSeries();
		const byId = new Map(expectedSeries.map((s) => [s.id as number, s]));

		const result = await buildSonarrCalendar({
			start: new Date('2026-05-01'),
			end: new Date('2026-05-31'),
			unmonitored: false,
			includeSeries: true
		});

		expect(result).toHaveLength(2);

		const ep1 = result.find((e) => e.title === 'S1E1');
		const ep2 = result.find((e) => e.title === 'S1E2');
		expect(ep1).toBeDefined();
		expect(ep2).toBeDefined();
		expect(ep1?.series).toEqual(byId.get(ep1?.seriesId as number));
		expect((ep1?.series as Record<string, unknown>).title).toBe('Show One');
		expect(ep2?.series).toEqual(byId.get(ep2?.seriesId as number));
		expect((ep2?.series as Record<string, unknown>).title).toBe('Show Two');
	});

	it('respects unmonitored flag and date range when includeSeries is true', async () => {
		seedTwoSeries();

		const withUnmonitored = await buildSonarrCalendar({
			start: new Date('2026-05-01'),
			end: new Date('2026-05-31'),
			unmonitored: true,
			includeSeries: true
		});
		expect(withUnmonitored).toHaveLength(3);
		expect(withUnmonitored.every((e) => e.series !== undefined)).toBe(true);

		const emptyRange = await buildSonarrCalendar({
			start: new Date('2026-01-01'),
			end: new Date('2026-01-31'),
			unmonitored: true,
			includeSeries: true
		});
		expect(emptyRange).toEqual([]);
	});
});
