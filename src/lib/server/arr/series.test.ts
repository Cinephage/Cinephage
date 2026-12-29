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
		searchTv: vi.fn(),
		getTVShow: vi.fn(),
		findByExternalId: vi.fn()
	}
}));

const { buildSeries, buildSeriesByArrId, buildSeriesLookup } = await import('./series.js');
const { buildEpisodesForSeries } = await import('./episodes.js');
const { tmdb } = await import('#lib/server/tmdb.js');

const SERIES_ID = 'series-1';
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

describe('buildSeries', () => {
	it('maps a series with a season and episodes to the expected shape', async () => {
		testDb.db
			.insert(series)
			.values({
				id: SERIES_ID,
				tmdbId: 200,
				title: 'Some Show',
				path: '/tv/some-show',
				rootFolderId: ROOT_FOLDER_ID,
				scoringProfileId: PROFILE_ID,
				status: 'Continuing',
				monitored: true,
				year: 2023
			})
			.run();
		testDb.db
			.insert(seasons)
			.values({ id: 'season-1', seriesId: SERIES_ID, seasonNumber: 1, monitored: true })
			.run();
		testDb.db
			.insert(episodes)
			.values([
				{
					id: 'ep-1',
					seriesId: SERIES_ID,
					seasonNumber: 1,
					episodeNumber: 1,
					title: 'Pilot',
					hasFile: true
				},
				{
					id: 'ep-2',
					seriesId: SERIES_ID,
					seasonNumber: 1,
					episodeNumber: 2,
					title: 'Episode Two',
					airDate: '2023-01-08',
					hasFile: false
				}
			])
			.run();
		testDb.db
			.insert(episodeFiles)
			.values({
				id: 'file-1',
				seriesId: SERIES_ID,
				seasonNumber: 1,
				episodeIds: ['ep-1'],
				relativePath: 'S01E01.mkv',
				size: 1_000_000_000,
				releaseGroup: 'GROUP'
			})
			.run();

		const [show] = await buildSeries();
		expect(show.title).toBe('Some Show');
		expect(show.status).toBe('continuing');
		expect(show.rootFolderPath).toBe('/tv');
		expect(Number.isInteger(show.id)).toBe(true);

		const seasonList = show.seasons as Array<{
			seasonNumber: number;
			statistics: { episodeCount: number; episodeFileCount: number; sizeOnDisk: number };
		}>;
		expect(seasonList).toHaveLength(1);
		expect(seasonList[0].statistics.episodeCount).toBe(2);
		expect(seasonList[0].statistics.episodeFileCount).toBe(1);
		expect(seasonList[0].statistics.sizeOnDisk).toBe(1_000_000_000);
	});

	it('counts the episodes that could be on disk: aired and monitored, or with a file', async () => {
		testDb.db
			.insert(series)
			.values({ id: SERIES_ID, tmdbId: 204, title: 'On Air', path: '/tv/on-air' })
			.run();
		testDb.db
			.insert(seasons)
			.values({ id: 'season-1', seriesId: SERIES_ID, seasonNumber: 1, monitored: true })
			.run();
		testDb.db
			.insert(episodes)
			.values(
				[
					{ airDate: '2020-01-01', hasFile: true },
					{ airDate: '2020-01-08', hasFile: false },
					{ airDate: '2020-01-15', hasFile: false, monitored: false },
					{ airDate: '2020-01-22', hasFile: true, monitored: false },
					{ airDate: '2999-01-01', hasFile: false },
					{ airDate: null, hasFile: false }
				].map((episode, i) => ({
					...episode,
					seriesId: SERIES_ID,
					seasonNumber: 1,
					episodeNumber: i + 1
				}))
			)
			.run();

		const [show] = await buildSeries();
		const counts = { episodeCount: 3, episodeFileCount: 2, totalEpisodeCount: 6 };
		expect(show.statistics).toMatchObject(counts);
		expect(show.seasons).toMatchObject([{ seasonNumber: 1, statistics: counts }]);
	});

	it('returns only the series with the TVDB id asked for', async () => {
		testDb.db
			.insert(series)
			.values([
				{ tmdbId: 1, tvdbId: 11, title: 'One', path: '/tv/one' },
				{ tmdbId: 2, tvdbId: 22, title: 'Two', path: '/tv/two' },
				{ tmdbId: 3, title: 'No TVDB id', path: '/tv/three' }
			])
			.run();

		expect(await buildSeries(22)).toMatchObject([{ title: 'Two', tvdbId: 22 }]);
		expect(await buildSeries(33)).toEqual([]);
		expect(await buildSeries()).toHaveLength(3);
	});

	it('buildSeriesByArrId finds the same record buildSeries returns', async () => {
		testDb.db
			.insert(series)
			.values({ id: SERIES_ID, tmdbId: 201, title: 'Lookup Show', path: '/tv/lookup-show' })
			.run();

		const [show] = await buildSeries();
		const found = await buildSeriesByArrId(show.id as number);
		expect(found).toEqual(show);
	});
});

describe('buildEpisodesForSeries', () => {
	it('resolves episodeFile from an episodeIds-linked file row', async () => {
		testDb.db
			.insert(series)
			.values({ id: SERIES_ID, tmdbId: 202, title: 'Episode Test', path: '/tv/episode-test' })
			.run();
		testDb.db
			.insert(episodes)
			.values({
				id: 'ep-3',
				seriesId: SERIES_ID,
				seasonNumber: 1,
				episodeNumber: 1,
				title: 'Ep',
				hasFile: true
			})
			.run();
		testDb.db
			.insert(episodeFiles)
			.values({
				id: 'file-2',
				seriesId: SERIES_ID,
				seasonNumber: 1,
				episodeIds: ['ep-3'],
				relativePath: 'S01E01.mkv',
				size: 500
			})
			.run();

		const [episode] = await buildEpisodesForSeries({ seriesId: SERIES_ID });
		expect(episode.hasFile).toBe(true);
		expect(episode.episodeFile).toBeDefined();
		expect((episode.episodeFile as { size: number }).size).toBe(500);
	});

	it('gives airDateUtc as a full timestamp, null when the date is not known', async () => {
		testDb.db
			.insert(series)
			.values({ id: SERIES_ID, tmdbId: 205, title: 'Dates', path: '/tv/dates' })
			.run();
		testDb.db
			.insert(episodes)
			.values(
				['2020-01-01', null, 'soon'].map((airDate, i) => ({
					airDate,
					seriesId: SERIES_ID,
					seasonNumber: 1,
					episodeNumber: i + 1
				}))
			)
			.run();

		const list = await buildEpisodesForSeries({ seriesId: SERIES_ID });
		expect(list.map((episode) => episode.airDateUtc)).toEqual([
			'2020-01-01T00:00:00.000Z',
			null,
			null
		]);
		expect(list[0].airDate).toBe('2020-01-01');
	});

	it('filters by seasonNumber when provided', async () => {
		testDb.db
			.insert(series)
			.values({ id: SERIES_ID, tmdbId: 203, title: 'Multi Season', path: '/tv/multi' })
			.run();
		testDb.db
			.insert(episodes)
			.values([
				{ id: 'ep-s1', seriesId: SERIES_ID, seasonNumber: 1, episodeNumber: 1 },
				{ id: 'ep-s2', seriesId: SERIES_ID, seasonNumber: 2, episodeNumber: 1 }
			])
			.run();

		const season1Episodes = await buildEpisodesForSeries({ seriesId: SERIES_ID, seasonNumber: 1 });
		expect(season1Episodes).toHaveLength(1);
		expect(season1Episodes[0].seasonNumber).toBe(1);
	});
});

describe('buildSeriesLookup', () => {
	it('resolves an already-added series by tvdb: term without calling TMDB', async () => {
		testDb.db
			.insert(series)
			.values({
				id: SERIES_ID,
				tmdbId: 200,
				tvdbId: 305288,
				title: 'Stranger Things',
				path: '/tv/stranger-things',
				rootFolderId: ROOT_FOLDER_ID
			})
			.run();

		const results = await buildSeriesLookup('tvdb:305288');

		expect(results).toHaveLength(1);
		expect(results[0].title).toBe('Stranger Things');
		expect(tmdb.findByExternalId).not.toHaveBeenCalled();
	});

	it('falls back to TMDB find-by-external-id for a tvdb: term not yet in the library', async () => {
		vi.mocked(tmdb.findByExternalId).mockResolvedValue({
			tv_results: [{ id: 999 }]
		} as Awaited<ReturnType<typeof tmdb.findByExternalId>>);
		vi.mocked(tmdb.getTVShow).mockResolvedValue({
			id: 999,
			name: 'New Show',
			overview: '',
			poster_path: null,
			backdrop_path: null,
			first_air_date: '2024-01-01',
			status: 'Continuing',
			genres: []
		} as unknown as Awaited<ReturnType<typeof tmdb.getTVShow>>);

		const results = await buildSeriesLookup('tvdb:12345');

		expect(tmdb.findByExternalId).toHaveBeenCalledWith('12345', 'tvdb_id');
		expect(results).toHaveLength(1);
		expect(results[0].title).toBe('New Show');
	});

	it('returns an empty array for a tvdb: term with no TMDB match', async () => {
		vi.mocked(tmdb.findByExternalId).mockResolvedValue({
			tv_results: []
		} as unknown as Awaited<ReturnType<typeof tmdb.findByExternalId>>);

		const results = await buildSeriesLookup('tvdb:0');

		expect(results).toEqual([]);
	});

	describe('a series that is not in the library yet', () => {
		const tmdbShow = {
			id: 999,
			name: 'New Show',
			overview: '',
			poster_path: null,
			backdrop_path: null,
			first_air_date: '2024-01-01',
			status: 'Returning Series',
			genres: [],
			// TMDB does not promise an order, the response must.
			seasons: [
				{ season_number: 2, episode_count: 8 },
				{ season_number: 0, episode_count: 3 },
				{ season_number: 1, episode_count: 8 },
				{ season_number: 3, episode_count: 8 }
			]
		} as unknown as Awaited<ReturnType<typeof tmdb.getTVShow>>;

		beforeEach(() => {
			vi.mocked(tmdb.findByExternalId).mockResolvedValue({
				tv_results: [{ id: 999 }]
			} as Awaited<ReturnType<typeof tmdb.findByExternalId>>);
			vi.mocked(tmdb.getTVShow).mockResolvedValue(tmdbShow);
		});

		it('lists the seasons the way real Sonarr does: regular seasons monitored, specials not', async () => {
			const [show] = await buildSeriesLookup('tvdb:12345');

			expect(show.id).toBe(0);
			expect(show.seasons).toEqual([
				{ seasonNumber: 0, monitored: false },
				{ seasonNumber: 1, monitored: true },
				{ seasonNumber: 2, monitored: true },
				{ seasonNumber: 3, monitored: true }
			]);
		});

		it('returns the TVDB id of a tvdb: term so the client can add by it', async () => {
			const [show] = await buildSeriesLookup('tvdb:12345');

			expect(show.tvdbId).toBe(12345);
			expect(show.tmdbId).toBe(999);
		});

		it('lists the seasons for a tmdb: term as well', async () => {
			const [show] = await buildSeriesLookup('tmdb:999');

			expect(show.seasons).toEqual([
				{ seasonNumber: 0, monitored: false },
				{ seasonNumber: 1, monitored: true },
				{ seasonNumber: 2, monitored: true },
				{ seasonNumber: 3, monitored: true }
			]);
		});

		it('keeps an empty season list when the metadata has no seasons', async () => {
			vi.mocked(tmdb.getTVShow).mockResolvedValue({
				...tmdbShow,
				seasons: undefined
			} as unknown as Awaited<ReturnType<typeof tmdb.getTVShow>>);

			const [show] = await buildSeriesLookup('tvdb:12345');

			expect(show.seasons).toEqual([]);
		});
	});
});

describe('buildSeries alternate titles', () => {
	function seed(count: number, titlesEach: number) {
		for (let i = 0; i < count; i++) {
			testDb.db
				.insert(series)
				.values({ id: `title-${i}`, tmdbId: 5000 + i, title: `Title ${i}`, path: `/tv/${i}` })
				.run();
			testDb.db
				.insert(alternateTitles)
				.values(
					Array.from({ length: titlesEach }, (_, n) => ({
						mediaType: 'series' as const,
						mediaId: `title-${i}`,
						title: `Alternate ${i}-${n}`,
						cleanTitle: `alternate ${i} ${n}`,
						source: n === 0 ? ('tmdb' as const) : ('user' as const)
					}))
				)
				.run();
		}
	}

	async function alternateTitleSelects(run: () => Promise<unknown>): Promise<string[]> {
		const prepare = vi.spyOn(testDb.sqlite, 'prepare');
		try {
			await run();
			return prepare.mock.calls
				.map(([query]) => query)
				.filter((query) => /from "alternate_titles"/i.test(query));
		} finally {
			prepare.mockRestore();
		}
	}

	it('gives each series its own titles and an empty list to one without', async () => {
		seed(1, 2);
		testDb.db
			.insert(series)
			.values({ id: 'bare', tmdbId: 4999, title: 'No Alternates', path: '/tv/bare' })
			.run();
		testDb.db
			.insert(alternateTitles)
			.values({
				mediaType: 'movie',
				mediaId: 'bare',
				title: 'Other Media Type',
				cleanTitle: 'other media type',
				source: 'user'
			})
			.run();

		const list = await buildSeries();
		const byTitle = new Map(list.map((item) => [item.title, item]));
		const expected = [0, 1].map((n) => ({
			id: expect.any(Number),
			sourceType: n === 0 ? 'tmdb' : 'user',
			title: `Alternate 0-${n}`,
			cleanTitle: `alternate 0 ${n}`
		}));
		expect(byTitle.get('Title 0')?.alternateTitles).toStrictEqual(expected);
		expect(byTitle.get('No Alternates')?.alternateTitles).toStrictEqual([]);

		for (const item of list) {
			expect(await buildSeriesByArrId(item.id as number)).toEqual(item);
		}
	});

	it('reads the alternate titles once for the whole list, not once per series', async () => {
		seed(200, 20);

		const queries = await alternateTitleSelects(buildSeries);

		expect(queries).toHaveLength(1);
	});

	it("reads only one series's titles for a single lookup", async () => {
		seed(3, 2);
		const [first] = await buildSeries();

		const queries = await alternateTitleSelects(() => buildSeriesByArrId(first.id as number));

		expect(queries).toHaveLength(1);
		expect(queries[0]).toContain('"alternate_titles"."media_id" = ?');
	});
});
