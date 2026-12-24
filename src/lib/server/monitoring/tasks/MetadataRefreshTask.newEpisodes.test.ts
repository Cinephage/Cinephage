import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { asc, eq } from 'drizzle-orm';
import { createTestDb, destroyTestDb } from '../../../../test/db-helper';
import { episodeFiles, episodes, seasons, series } from '#lib/server/db/schema.js';
import { toDateString } from '#lib/utils/format.js';

const testDb = createTestDb();

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	},
	get sqlite() {
		return testDb.sqlite;
	},
	initializeDatabase: vi.fn().mockResolvedValue(undefined)
}));

const tmdbMock = vi.hoisted(() => ({
	getRegion: vi.fn(),
	getTVShow: vi.fn(),
	getSeason: vi.fn(),
	getEpisodeGroup: vi.fn(),
	getEpisodeGroups: vi.fn()
}));
const loggerMock = vi.hoisted(() => ({
	info: vi.fn(),
	error: vi.fn(),
	warn: vi.fn(),
	debug: vi.fn()
}));
vi.mock('#lib/logging/index.js', () => ({
	logger: loggerMock,
	createChildLogger: () => loggerMock
}));

vi.mock('#lib/server/tmdb.js', () => ({ tmdb: tmdbMock }));

const tvmazeMock = vi.hoisted(() => ({
	getTvmazeEpisodes: vi.fn(),
	lookupTvmazeShowId: vi.fn()
}));
vi.mock('#lib/server/providers/tvmaze.js', () => tvmazeMock);

const { executeMetadataRefreshTask } = await import('./MetadataRefreshTask.js');
const { startRefresh, stopRefresh } = await import('#lib/server/library/ActiveSearchTracker.js');

const SERIES_ID = 'series-1';
const TMDB_ID = 500;
const daysAgo = (days: number) => {
	const date = new Date();
	date.setDate(date.getDate() - days);
	return toDateString(date);
};
const AIRED = daysAgo(5);
/** Aired so long ago that a new row is catch-up, not news. */
const LONG_AGO = '2020-01-01';
const UPCOMING = '2999-01-01';

interface SourceEpisode {
	id: number;
	season_number: number;
	episode_number: number;
	name: string;
	overview: string;
	air_date: string | null;
	runtime: number;
}

function ep(season: number, number: number, overrides: Partial<SourceEpisode> = {}): SourceEpisode {
	return {
		id: season * 100 + number,
		season_number: season,
		episode_number: number,
		name: `S${season}E${number}`,
		overview: '',
		air_date: AIRED,
		runtime: 40,
		...overrides
	};
}

/** What TMDB lists now: seasons by number, each with its episodes. */
function sourceLists(
	bySeason: Record<number, SourceEpisode[]>,
	details: Record<string, unknown> = {}
): void {
	const all = Object.values(bySeason).flat();
	const aired = all.filter(
		(e) => e.season_number > 0 && e.air_date !== null && e.air_date <= AIRED
	);
	tmdbMock.getTVShow.mockResolvedValue({
		id: TMDB_ID,
		name: 'Test Series',
		original_name: 'Test Series',
		original_language: 'en',
		overview: '',
		poster_path: null,
		backdrop_path: null,
		status: 'Returning Series',
		networks: [],
		genres: [],
		first_air_date: AIRED,
		seasons: Object.entries(bySeason).map(([number, list]) => ({
			season_number: Number(number),
			name: `Season ${number}`,
			overview: '',
			poster_path: null,
			air_date: AIRED,
			episode_count: list.length
		})),
		last_episode_to_air: aired.at(-1) ?? null,
		next_episode_to_air: null,
		...details
	});
	tmdbMock.getSeason.mockImplementation(async (_id: number, number: number) => ({
		season_number: number,
		episodes: bySeason[number]
	}));
}

function seed(
	bySeason: Record<number, { monitored: boolean; episodes: Record<string, unknown>[] }>,
	overrides: Partial<typeof series.$inferInsert> = {}
): void {
	testDb.db
		.insert(series)
		.values({
			id: SERIES_ID,
			tmdbId: TMDB_ID,
			title: 'Test Series',
			path: 'Test Series',
			status: 'Returning Series',
			...overrides
		})
		.run();
	for (const [number, season] of Object.entries(bySeason)) {
		const seasonNumber = Number(number);
		const seasonId = `season-${seasonNumber}`;
		testDb.db
			.insert(seasons)
			.values({
				id: seasonId,
				seriesId: SERIES_ID,
				seasonNumber,
				monitored: season.monitored,
				episodeCount: season.episodes.length
			})
			.run();
		season.episodes.forEach((overridesForEpisode, index) => {
			testDb.db
				.insert(episodes)
				.values({
					id: `ep-${seasonNumber}-${index + 1}`,
					seriesId: SERIES_ID,
					seasonId,
					tmdbId: seasonNumber * 100 + index + 1,
					seasonNumber,
					episodeNumber: index + 1,
					title: `Stored ${index + 1}`,
					airDate: AIRED,
					monitored: season.monitored,
					...overridesForEpisode
				})
				.run();
		});
	}
}

const storedSeasons = () =>
	testDb.db.select().from(seasons).orderBy(asc(seasons.seasonNumber)).all();
const storedEpisodes = () =>
	testDb.db
		.select()
		.from(episodes)
		.orderBy(asc(episodes.seasonNumber), asc(episodes.episodeNumber))
		.all();
const storedSeries = () => testDb.db.select().from(series).where(eq(series.id, SERIES_ID)).get()!;

/** `S1E2` -> monitored flag, for every stored episode. */
const episodeFlags = () =>
	Object.fromEntries(
		storedEpisodes().map((e) => [`S${e.seasonNumber}E${e.episodeNumber}`, e.monitored])
	);
const seasonFlags = () =>
	Object.fromEntries(storedSeasons().map((s) => [s.seasonNumber, s.monitored]));

beforeEach(() => {
	testDb.db.delete(episodeFiles).run();
	testDb.db.delete(episodes).run();
	testDb.db.delete(seasons).run();
	testDb.db.delete(series).run();
	vi.resetAllMocks();
	tmdbMock.getRegion.mockResolvedValue('US');
});

afterAll(() => {
	destroyTestDb(testDb);
});

describe('MetadataRefreshTask: episodes listed after a series was added', () => {
	it('adds a new episode of a stored season and a new season', async () => {
		seed({ 1: { monitored: true, episodes: [{ hasFile: true }, {}] } });
		sourceLists({ 1: [ep(1, 1), ep(1, 2), ep(1, 3)], 2: [ep(2, 1)] });

		const result = await executeMetadataRefreshTask(null);

		expect(result).toMatchObject({
			itemsProcessed: 1,
			itemsGrabbed: 1,
			errors: 0,
			details: { episodesAdded: 2, catchUpEpisodes: 0 }
		});
		expect(episodeFlags()).toEqual({ S1E1: true, S1E2: true, S1E3: true, S2E1: true });
		expect(seasonFlags()).toEqual({ 1: true, 2: true });

		// The search needs the season link, the number, the id and the air date.
		const [, , added, inNewSeason] = storedEpisodes();
		expect(added).toMatchObject({
			seasonId: 'season-1',
			tmdbId: 103,
			title: 'S1E3',
			airDate: AIRED,
			hasFile: false
		});
		expect(inNewSeason.seasonId).toBe(storedSeasons()[1].id);

		expect(storedSeries()).toMatchObject({ episodeCount: 4, episodeFileCount: 1 });
		expect(storedSeasons().map((s) => s.episodeCount)).toEqual([3, 1]);
	});

	it('counts the episodes by the same rule as the rest of the library', async () => {
		// A season released at once: a file is there before the air date.
		seed({ 1: { monitored: true, episodes: [{ hasFile: true, airDate: UPCOMING }] } });
		const upcoming = { air_date: UPCOMING };
		sourceLists({ 1: [ep(1, 1, upcoming)], 2: [ep(2, 1, upcoming), ep(2, 2, upcoming)] });

		await executeMetadataRefreshTask(null);

		expect(storedSeries()).toMatchObject({ episodeCount: 1, episodeFileCount: 1 });
		// A season still to come keeps the number it was announced with.
		expect(storedSeasons().map((s) => s.episodeCount)).toEqual([1, 2]);
	});

	describe.each([
		{ seasonMonitored: true, monitorNewItems: 'all' },
		{ seasonMonitored: true, monitorNewItems: 'none' },
		{ seasonMonitored: false, monitorNewItems: 'all' },
		{ seasonMonitored: false, monitorNewItems: 'none' }
	])(
		'stored season monitored=$seasonMonitored, monitorNewItems=$monitorNewItems',
		({ seasonMonitored, monitorNewItems }) => {
			it.each([true, false])('series monitored=%s', async (monitored) => {
				seed({ 1: { monitored: seasonMonitored, episodes: [{}] } }, { monitorNewItems, monitored });
				sourceLists({ 1: [ep(1, 1), ep(1, 2)], 2: [ep(2, 1), ep(2, 2)] });

				await executeMetadataRefreshTask(null);

				const followsSetting = monitorNewItems === 'all';
				expect(seasonFlags()).toEqual({ 1: seasonMonitored, 2: followsSetting });
				expect(episodeFlags()).toEqual({
					S1E1: seasonMonitored,
					S1E2: seasonMonitored,
					S2E1: followsSetting,
					S2E2: followsSetting
				});
				expect(storedSeries().monitored).toBe(monitored);
			});
		}
	);

	it.each([
		{ monitorNewItems: 'all', monitorSpecials: true, expected: true },
		{ monitorNewItems: 'all', monitorSpecials: false, expected: false },
		{ monitorNewItems: 'none', monitorSpecials: true, expected: false },
		{ monitorNewItems: 'none', monitorSpecials: false, expected: false }
	])(
		'new specials: monitorNewItems=$monitorNewItems, monitorSpecials=$monitorSpecials -> $expected',
		async ({ expected, ...settings }) => {
			seed({ 1: { monitored: true, episodes: [{}] } }, settings);
			sourceLists({ 0: [ep(0, 1)], 1: [ep(1, 1)] });

			await executeMetadataRefreshTask(null);

			expect(seasonFlags()).toEqual({ 0: expected, 1: true });
			expect(episodeFlags()).toEqual({ S0E1: expected, S1E1: true });
		}
	);

	it('changes nothing about stored rows, whatever their flags differ from', async () => {
		seed({ 1: { monitored: true, episodes: [{ monitored: false, hasFile: true }, {}] } });
		testDb.db
			.insert(episodeFiles)
			.values({ seriesId: SERIES_ID, seasonNumber: 1, episodeIds: ['ep-1-1'], relativePath: 'a' })
			.run();
		const before = storedEpisodes();
		const filesBefore = testDb.db.select().from(episodeFiles).all();
		sourceLists({ 1: [ep(1, 1), ep(1, 2), ep(1, 3)] });

		await executeMetadataRefreshTask(null);

		expect(storedEpisodes().slice(0, 2)).toEqual(before);
		expect(storedEpisodes()).toHaveLength(3);
		expect(testDb.db.select().from(episodeFiles).all()).toEqual(filesBefore);
	});

	it('leaves removed and renumbered episodes alone', async () => {
		seed({ 1: { monitored: true, episodes: [{}, {}, {}] } });
		// 102 is gone, 103 moved up to its number, 104 is new behind it - at a
		// number a stored episode holds. 105 is new at a free number.
		sourceLists({
			1: [ep(1, 1), ep(1, 2, { id: 103 }), ep(1, 3, { id: 104 }), ep(1, 4, { id: 105 })]
		});

		await executeMetadataRefreshTask(null);

		expect(storedEpisodes().map((e) => [e.episodeNumber, e.tmdbId])).toEqual([
			[1, 101],
			[2, 102],
			[3, 103],
			[4, 105]
		]);
	});

	it('does not create a season for episodes that only moved there', async () => {
		seed({ 1: { monitored: true, episodes: [{}, {}] } });
		sourceLists({ 1: [ep(1, 1)], 2: [ep(2, 1, { id: 102 })] });

		await executeMetadataRefreshTask(null);

		expect(seasonFlags()).toEqual({ 1: true });
		expect(storedEpisodes()).toHaveLength(2);
	});

	it.each([
		{ monitorNewItems: 'all', switchedOff: false, expected: true },
		{ monitorNewItems: 'all', switchedOff: true, expected: false },
		{ monitorNewItems: 'none', switchedOff: false, expected: false }
	])(
		'fills an announced season later: monitorNewItems=$monitorNewItems, switched off=$switchedOff -> $expected',
		async ({ monitorNewItems, switchedOff, expected }) => {
			seed({ 1: { monitored: true, episodes: [{}] } }, { monitorNewItems });
			sourceLists({ 1: [ep(1, 1)], 2: [] });
			await executeMetadataRefreshTask(null);
			expect(seasonFlags()).toEqual({ 1: true, 2: monitorNewItems === 'all' });

			if (switchedOff) {
				testDb.db
					.update(seasons)
					.set({ monitored: false })
					.where(eq(seasons.seasonNumber, 2))
					.run();
			}
			sourceLists({ 1: [ep(1, 1)], 2: [ep(2, 1)] });
			await executeMetadataRefreshTask(null);

			expect(episodeFlags()).toEqual({ S1E1: true, S2E1: expected });
		}
	);

	describe.each(['all', 'none'])(
		'a stored season without episodes, monitorNewItems=%s',
		(monitorNewItems) => {
			const lists = (bySeason: Record<number, SourceEpisode[]>) =>
				sourceLists({ 1: [ep(1, 1), ep(1, 2)], ...bySeason });

			it.each([true, false])('follows its own flag (%s)', async (monitored) => {
				seed(
					{
						1: { monitored: true, episodes: [{}, {}] },
						2: { monitored, episodes: [] }
					},
					{ monitorNewItems }
				);
				lists({ 2: [ep(2, 1), ep(2, 2)] });

				await executeMetadataRefreshTask(null);

				expect(episodeFlags()).toMatchObject({ S2E1: monitored, S2E2: monitored });
				expect(seasonFlags()).toEqual({ 1: true, 2: monitored });
			});

			it('follows its flag next to a season that is switched off', async () => {
				seed(
					{
						1: { monitored: false, episodes: [{}, {}] },
						2: { monitored: true, episodes: [] }
					},
					{ monitorNewItems }
				);
				lists({ 2: [ep(2, 1)] });

				await executeMetadataRefreshTask(null);

				expect(episodeFlags()).toEqual({ S1E1: false, S1E2: false, S2E1: true });
			});

			it('stays unmonitored after a pilot add, which flags every season', async () => {
				seed(
					{
						1: { monitored: true, episodes: [{}, { monitored: false }] },
						2: { monitored: true, episodes: [] }
					},
					{ monitorNewItems }
				);
				lists({ 2: [ep(2, 1)] });

				await executeMetadataRefreshTask(null);

				expect(episodeFlags()).toEqual({ S1E1: true, S1E2: false, S2E1: false });
			});

			it('adds its old episodes unmonitored', async () => {
				seed(
					{
						1: { monitored: true, episodes: [{}, {}] },
						2: { monitored: true, episodes: [] }
					},
					{ monitorNewItems }
				);
				lists({ 2: [ep(2, 1, { air_date: LONG_AGO }), ep(2, 2)] });

				const result = await executeMetadataRefreshTask(null);

				expect(episodeFlags()).toMatchObject({ S2E1: false, S2E2: true });
				expect(result.details).toEqual({ episodesAdded: 2, catchUpEpisodes: 1 });
			});
		}
	);

	it('requests only the seasons that are incomplete', async () => {
		seed({
			1: { monitored: true, episodes: [{}] },
			2: { monitored: true, episodes: [{}] }
		});
		sourceLists({ 1: [ep(1, 1)], 2: [ep(2, 1), ep(2, 2)] });

		await executeMetadataRefreshTask(null);
		expect(tmdbMock.getSeason.mock.calls).toEqual([[TMDB_ID, 2, null]]);

		tmdbMock.getSeason.mockClear();
		await executeMetadataRefreshTask(null);
		expect(tmdbMock.getSeason).not.toHaveBeenCalled();
	});

	it('notices a new episode when another one of the season was removed', async () => {
		seed({ 1: { monitored: true, episodes: [{}, {}] } });
		const next = ep(1, 3, { air_date: UPCOMING });
		sourceLists({ 1: [ep(1, 1), next] }, { next_episode_to_air: next });

		await executeMetadataRefreshTask(null);

		expect(Object.keys(episodeFlags())).toEqual(['S1E1', 'S1E2', 'S1E3']);
	});

	it('dates an episode that was stored before its air date was known', async () => {
		seed({ 1: { monitored: true, episodes: [{}, { airDate: null }, { airDate: UPCOMING }] } });
		sourceLists({ 1: [ep(1, 1, { air_date: '2020-02-02' }), ep(1, 2), ep(1, 3)] });
		const before = storedEpisodes();

		await executeMetadataRefreshTask(null);

		// Only the date changes, and only where the stored one is not in the past.
		expect(storedEpisodes()).toEqual([
			before[0],
			{ ...before[1], airDate: AIRED },
			{ ...before[2], airDate: AIRED }
		]);
		expect(storedSeries().episodeCount).toBe(3);
	});

	it('keeps a stored air date the source dropped or gives to another episode', async () => {
		seed({ 1: { monitored: true, episodes: [{ airDate: UPCOMING }, { airDate: null }] } });
		sourceLists({ 1: [ep(1, 1, { air_date: null }), ep(1, 2, { id: 999 })] });

		await executeMetadataRefreshTask(null);

		expect(storedEpisodes().map((e) => e.airDate)).toEqual([UPCOMING, null]);
	});

	it.each([
		{ monitored: true, hasFile: false, requests: 1 },
		{ monitored: false, hasFile: false, requests: 0 },
		{ monitored: true, hasFile: true, requests: 0 }
	])(
		'an upcoming episode with monitored=$monitored, hasFile=$hasFile costs $requests requests',
		async ({ requests, ...flags }) => {
			const next = ep(1, 2, { air_date: UPCOMING });
			seed({ 1: { monitored: true, episodes: [{}, { airDate: UPCOMING, ...flags }] } });
			sourceLists({ 1: [ep(1, 1), next] }, { next_episode_to_air: next });

			await executeMetadataRefreshTask(null);

			expect(tmdbMock.getSeason).toHaveBeenCalledTimes(requests);
		}
	);

	it.each([
		{ stored: 'Ended', source: 'Ended', adds: false },
		{ stored: 'Canceled', source: 'Canceled', adds: false },
		{ stored: 'Returning Series', source: 'Ended', adds: true },
		{ stored: 'Ended', source: 'Returning Series', adds: true }
	])('status $stored -> $source: adds=$adds', async ({ stored, source, adds }) => {
		seed({ 1: { monitored: true, episodes: [{}] } }, { status: stored });
		sourceLists({ 1: [ep(1, 1), ep(1, 2)] }, { status: source });

		await executeMetadataRefreshTask(null);

		expect(storedEpisodes()).toHaveLength(adds ? 2 : 1);
		expect(tmdbMock.getSeason).toHaveBeenCalledTimes(adds ? 1 : 0);
		expect(storedSeries().status).toBe(source);
	});

	it('still refreshes the series and retries later when a season cannot be fetched', async () => {
		seed({ 1: { monitored: true, episodes: [{}] } });
		sourceLists({ 1: [ep(1, 1), ep(1, 2)] }, { name: 'New Title' });
		tmdbMock.getSeason.mockRejectedValueOnce(new Error('TMDB down'));

		const result = await executeMetadataRefreshTask(null);
		expect(result.errors).toBe(0);
		expect(storedSeries().title).toBe('New Title');
		expect(storedEpisodes()).toHaveLength(1);
		expect(loggerMock.warn).toHaveBeenCalledWith(
			expect.objectContaining({ seriesId: SERIES_ID, seasonNumber: 1 }),
			expect.stringContaining('Season could not be fetched')
		);

		await executeMetadataRefreshTask(null);
		expect(storedEpisodes()).toHaveLength(2);
	});

	it('does not store a new season whose episodes could not be fetched', async () => {
		seed({ 1: { monitored: true, episodes: [{}] } });
		sourceLists({ 1: [ep(1, 1)], 2: [ep(2, 1, { air_date: LONG_AGO })] });
		tmdbMock.getSeason.mockRejectedValueOnce(new Error('TMDB down'));

		await executeMetadataRefreshTask(null);
		expect(seasonFlags()).toEqual({ 1: true });

		await executeMetadataRefreshTask(null);
		expect(seasonFlags()).toEqual({ 1: true, 2: false });
	});

	it('keeps refreshing this and the other series when adding episodes fails', async () => {
		seed({ 1: { monitored: true, episodes: [{}] } });
		testDb.db
			.insert(series)
			.values({ id: 'series-2', tmdbId: 501, title: 'Other', path: 'Other', status: 'Ended' })
			.run();
		// A value SQLite cannot bind makes the insert throw.
		const broken = ep(1, 2, { name: { bad: true } as unknown as string });
		sourceLists({ 1: [ep(1, 1), broken] }, { name: 'New Title' });
		tmdbMock.getSeason.mockImplementation(async (tmdbId: number) => ({
			season_number: 1,
			episodes: tmdbId === TMDB_ID ? [ep(1, 1), broken] : [ep(1, 1), ep(1, 2)]
		}));

		const result = await executeMetadataRefreshTask(null);

		expect(result).toMatchObject({ itemsProcessed: 2, itemsGrabbed: 2, errors: 1 });
		expect(testDb.db.select({ title: series.title }).from(series).all()).toEqual([
			{ title: 'New Title' },
			{ title: 'New Title' }
		]);
		expect(storedEpisodes().map((e) => e.seriesId)).toEqual([SERIES_ID, 'series-2', 'series-2']);
	});

	it('stays out of the way of a manual refresh', async () => {
		seed({ 1: { monitored: true, episodes: [{}] } });
		sourceLists({ 1: [ep(1, 1), ep(1, 2)] });
		startRefresh('manual', { seriesId: SERIES_ID });
		try {
			await executeMetadataRefreshTask(null);
		} finally {
			stopRefresh('manual');
		}
		expect(storedEpisodes()).toHaveLength(1);
	});

	it('drops the plan when the ordering changed while it was fetched', async () => {
		seed({ 1: { monitored: true, episodes: [{}] } });
		sourceLists({ 1: [ep(1, 1), ep(1, 2)] });
		tmdbMock.getSeason.mockImplementation(async () => {
			testDb.db.update(series).set({ episodeOrdering: 'tvdb' }).run();
			return { season_number: 1, episodes: [ep(1, 1), ep(1, 2)] };
		});

		await executeMetadataRefreshTask(null);

		expect(storedEpisodes()).toHaveLength(1);
	});
});

describe('MetadataRefreshTask: missed episodes are added, not downloaded', () => {
	const old = (season: number, number: number) => ep(season, number, { air_date: LONG_AGO });

	it.each(['all', 'none'])(
		'adds seasons missed long ago unmonitored (monitorNewItems=%s)',
		async (monitorNewItems) => {
			seed({ 1: { monitored: true, episodes: [{}] } }, { monitorNewItems });
			sourceLists({ 1: [ep(1, 1)], 2: [old(2, 1), old(2, 2)], 3: [old(3, 1)] });

			const result = await executeMetadataRefreshTask(null);

			expect(seasonFlags()).toEqual({ 1: true, 2: false, 3: false });
			expect(episodeFlags()).toEqual({ S1E1: true, S2E1: false, S2E2: false, S3E1: false });
			// Counted only where age is the reason; with "none" they are off anyway.
			expect(result.details).toEqual({
				episodesAdded: 3,
				catchUpEpisodes: monitorNewItems === 'all' ? 3 : 0
			});
		}
	);

	it.each([
		{ name: 'recent', air_date: AIRED },
		{ name: 'upcoming', air_date: UPCOMING },
		{ name: 'undated', air_date: null }
	])('monitors a new season for its $name episode, but not its old one', async ({ air_date }) => {
		seed({ 1: { monitored: true, episodes: [{}] } });
		sourceLists({ 1: [ep(1, 1)], 2: [old(2, 1), ep(2, 2, { air_date })] });

		const result = await executeMetadataRefreshTask(null);

		expect(seasonFlags()).toEqual({ 1: true, 2: true });
		expect(episodeFlags()).toEqual({ S1E1: true, S2E1: false, S2E2: true });
		expect(result.details).toEqual({ episodesAdded: 2, catchUpEpisodes: 1 });
	});

	it('draws the line after 30 days', async () => {
		seed({ 1: { monitored: true, episodes: [{}] } });
		sourceLists({
			1: [ep(1, 1), ep(1, 2, { air_date: daysAgo(31) }), ep(1, 3, { air_date: daysAgo(30) })]
		});

		await executeMetadataRefreshTask(null);

		expect(episodeFlags()).toEqual({ S1E1: true, S1E2: false, S1E3: true });
	});

	it('adds old specials unmonitored even with monitorSpecials', async () => {
		seed({ 1: { monitored: true, episodes: [{}] } }, { monitorSpecials: true });
		sourceLists({ 0: [old(0, 1)], 1: [ep(1, 1)] });

		await executeMetadataRefreshTask(null);

		expect(seasonFlags()).toEqual({ 0: false, 1: true });
		expect(episodeFlags()).toEqual({ S0E1: false, S1E1: true });
	});
});

describe('MetadataRefreshTask: which stored seasons are followed', () => {
	const on = { monitored: true };
	const off = { monitored: false };

	describe.each(['all', 'none'])('monitorNewItems=%s', (monitorNewItems) => {
		it.each([
			{ name: 'a pilot add', stored: [on, off, off], expected: false },
			{ name: 'one requested episode in the middle', stored: [off, on, off], expected: false },
			{ name: 'one requested episode, the newest', stored: [off, off, on], expected: true },
			{ name: 'a followed season', stored: [on, on, on], expected: true },
			{ name: 'a followed season with one switched off', stored: [on, off, on], expected: true }
		])('$name: new episodes monitored=$expected', async ({ stored, expected }) => {
			seed({ 1: { monitored: true, episodes: stored } }, { monitorNewItems });
			sourceLists({ 1: [1, 2, 3, 4, 5].map((n) => ep(1, n)) });

			await executeMetadataRefreshTask(null);

			expect(storedEpisodes().map((e) => e.monitored)).toEqual([
				...stored.map((e) => e.monitored),
				expected,
				expected
			]);
			expect(seasonFlags()).toEqual({ 1: true });
		});

		it('a season that is switched off stays off, whatever its episodes say', async () => {
			seed({ 1: { monitored: false, episodes: [on, on] } }, { monitorNewItems });
			sourceLists({ 1: [ep(1, 1), ep(1, 2), ep(1, 3)] });

			await executeMetadataRefreshTask(null);

			expect(episodeFlags()).toEqual({ S1E1: true, S1E2: true, S1E3: false });
		});

		it('a pilot add also leaves the other seasons it flagged alone', async () => {
			seed(
				{
					1: { monitored: true, episodes: [on, off] },
					2: { monitored: true, episodes: [off] }
				},
				{ monitorNewItems }
			);
			sourceLists({ 1: [ep(1, 1), ep(1, 2)], 2: [ep(2, 1), ep(2, 2), ep(2, 3)] });

			await executeMetadataRefreshTask(null);

			expect(episodeFlags()).toEqual({
				S1E1: true,
				S1E2: false,
				S2E1: false,
				S2E2: false,
				S2E3: false
			});
		});

		it('a followed season that missed weeks is still followed afterwards', async () => {
			seed({ 1: { monitored: true, episodes: [on] } }, { monitorNewItems });
			const listed = [
				ep(1, 1),
				...[45, 38, 5].map((d, i) => ep(1, i + 2, { air_date: daysAgo(d) }))
			];
			sourceLists({ 1: listed });
			await executeMetadataRefreshTask(null);
			expect(episodeFlags()).toEqual({ S1E1: true, S1E2: false, S1E3: false, S1E4: true });

			sourceLists({ 1: [...listed, ep(1, 5)] });
			await executeMetadataRefreshTask(null);
			expect(episodeFlags()).toMatchObject({ S1E3: false, S1E4: true, S1E5: true });
		});
	});
});

describe('MetadataRefreshTask: new episodes under an alternate ordering', () => {
	const groupOf = (...groups: SourceEpisode[][]) => ({
		id: 'group-1',
		groups: groups.map((list, index) => ({ name: `Part ${index + 1}`, episodes: list }))
	});

	/** TMDB has one season of three; the ordering stores it as 1x1, 1x2, 2x1. */
	const splitSeason = (monitored: { 1: boolean; 2: boolean }) => ({
		1: { monitored: monitored[1], episodes: [{ tmdbId: 101 }, { tmdbId: 102 }] },
		2: { monitored: monitored[2], episodes: [{ tmdbId: 103 }] }
	});

	it.each(['all', 'none'])(
		'numbers new episodes by the stored episode group (monitorNewItems=%s)',
		async (monitorNewItems) => {
			seed(splitSeason({ 1: true, 2: false }), {
				episodeOrdering: 'tmdb_group',
				episodeGroupId: 'group-1',
				monitorNewItems
			});
			sourceLists({ 1: [1, 2, 3, 4, 5].map((n) => ep(1, n)) });
			tmdbMock.getEpisodeGroup.mockResolvedValue(
				groupOf([ep(1, 1), ep(1, 2)], [ep(1, 3), ep(1, 4)], [ep(1, 5)])
			);

			await executeMetadataRefreshTask(null);

			const isNew = monitorNewItems === 'all';
			expect(seasonFlags()).toEqual({ 1: true, 2: false, 3: isNew });
			expect(episodeFlags()).toEqual({
				S1E1: true,
				S1E2: true,
				S2E1: false,
				S2E2: false,
				S3E1: isNew
			});
			expect(storedSeries()).toMatchObject({
				episodeOrdering: 'tmdb_group',
				episodeGroupId: 'group-1'
			});
			expect(tmdbMock.getSeason).not.toHaveBeenCalled();
		}
	);

	it.each([
		['cannot be fetched', () => tmdbMock.getEpisodeGroup.mockRejectedValue(new Error('404'))],
		['is empty', () => tmdbMock.getEpisodeGroup.mockResolvedValue(groupOf([]))]
	])('never falls back to TMDB order when the group %s', async (_case, arrange) => {
		seed(splitSeason({ 1: true, 2: true }), {
			episodeOrdering: 'tmdb_group',
			episodeGroupId: 'group-1'
		});
		sourceLists({ 1: [1, 2, 3, 4].map((n) => ep(1, n)) });
		arrange();

		await executeMetadataRefreshTask(null);

		expect(Object.keys(episodeFlags())).toEqual(['S1E1', 'S1E2', 'S2E1']);
		expect(storedSeries().episodeOrdering).toBe('tmdb_group');
		expect(tmdbMock.getSeason).not.toHaveBeenCalled();
	});

	const external = (season: number, number: number, airDate: string | null = AIRED) => ({
		seasonNumber: season,
		episodeNumber: number,
		airDate
	});

	it('numbers new episodes by the external source once they have aired', async () => {
		seed(splitSeason({ 1: true, 2: true }), {
			episodeOrdering: 'tvmaze',
			tvmazeId: 7,
			monitorNewItems: 'none'
		});
		// 104 aired and the source lists it; 105 is known to TMDB only.
		sourceLists({
			1: [ep(1, 1), ep(1, 2), ep(1, 3), ep(1, 4), ep(1, 5, { air_date: UPCOMING })]
		});
		tvmazeMock.getTvmazeEpisodes.mockResolvedValue([
			external(1, 1),
			external(1, 2),
			external(2, 1),
			external(3, 1)
		]);

		await executeMetadataRefreshTask(null);

		expect(storedEpisodes().map((e) => [e.seasonNumber, e.episodeNumber, e.tmdbId])).toEqual([
			[1, 1, 101],
			[1, 2, 102],
			[2, 1, 103],
			[3, 1, 104]
		]);
		expect(seasonFlags()).toEqual({ 1: true, 2: true, 3: false });
		expect(storedSeries().episodeOrdering).toBe('tvmaze');
	});

	it('asks an external source only after an episode aired that is not stored', async () => {
		seed(splitSeason({ 1: true, 2: true }), { episodeOrdering: 'tvmaze', tvmazeId: 7 });
		sourceLists({ 1: [ep(1, 1), ep(1, 2), ep(1, 3), ep(1, 4, { air_date: UPCOMING })] });

		await executeMetadataRefreshTask(null);

		expect(tvmazeMock.getTvmazeEpisodes).not.toHaveBeenCalled();
		expect(tmdbMock.getSeason).not.toHaveBeenCalled();
		expect(storedEpisodes()).toHaveLength(3);
	});

	it('dates an upcoming episode of an external ordering once it has aired', async () => {
		const seasonsOf = splitSeason({ 1: true, 2: true });
		seed(
			{ ...seasonsOf, 2: { monitored: true, episodes: [{ tmdbId: 103, airDate: null }] } },
			{ episodeOrdering: 'tvmaze', tvmazeId: 7 }
		);
		sourceLists({ 1: [ep(1, 1), ep(1, 2), ep(1, 3)] });
		tvmazeMock.getTvmazeEpisodes.mockResolvedValue([
			external(1, 1),
			external(1, 2),
			external(2, 1)
		]);

		await executeMetadataRefreshTask(null);

		expect(storedEpisodes().map((e) => e.airDate)).toEqual([AIRED, AIRED, AIRED]);
		expect(Object.keys(episodeFlags())).toEqual(['S1E1', 'S1E2', 'S2E1']);
	});

	it.each([
		{ monitored: true, expected: AIRED },
		{ monitored: false, expected: null }
	])(
		'dates a stored episode that precedes the last aired one (monitored=$monitored)',
		async ({ monitored, expected }) => {
			const stored = splitSeason({ 1: true, 2: true });
			seed(
				{
					...stored,
					1: { monitored: true, episodes: [{ tmdbId: 101 }, { airDate: null, monitored }] }
				},
				{ episodeOrdering: 'tvmaze', tvmazeId: 7 }
			);
			sourceLists({ 1: [ep(1, 1), ep(1, 2), ep(1, 3)] });
			tvmazeMock.getTvmazeEpisodes.mockResolvedValue([
				external(1, 1),
				external(1, 2),
				external(2, 1)
			]);

			await executeMetadataRefreshTask(null);

			expect(storedEpisodes().map((e) => e.airDate)).toEqual([AIRED, expected, AIRED]);
			expect(tvmazeMock.getTvmazeEpisodes).toHaveBeenCalledTimes(monitored ? 1 : 0);
		}
	);

	it('adds nothing while the external numbering does not line up', async () => {
		seed(splitSeason({ 1: true, 2: true }), { episodeOrdering: 'tvmaze', tvmazeId: 7 });
		sourceLists({ 1: [1, 2, 3, 4].map((n) => ep(1, n)) });
		tvmazeMock.getTvmazeEpisodes.mockResolvedValue([
			external(1, 1),
			external(1, 2),
			external(2, 1)
		]);

		await executeMetadataRefreshTask(null);

		expect(storedEpisodes()).toHaveLength(3);
		expect(storedSeries().episodeOrdering).toBe('tvmaze');
	});
});
