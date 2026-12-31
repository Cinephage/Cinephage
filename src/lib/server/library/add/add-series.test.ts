/**
 * Unit tests for the shared series-add orchestrator, focused on episode
 * selection: monitoredEpisodes wins over monitorType, seasons containing
 * picked episodes become monitored, and the historical monitoredSeasons
 * path keeps working. TMDB boundary mocked; database real.
 */

import { describe, it, expect, afterAll, afterEach, beforeEach, vi } from 'vitest';
import {
	createTestDb,
	destroyTestDb,
	clearTestDb,
	type TestDatabase
} from '../../../../test/db-helper';
import { series, seasons, episodes, rootFolders, libraries } from '#lib/server/db/schema.js';

const testDb: TestDatabase = createTestDb();

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	}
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
	triggerSeriesSearch: vi.fn(async () => ({ triggered: true }))
}));
vi.mock('#lib/server/library/LibraryAddService.js', () => libraryAddMock);

vi.mock('#lib/server/subtitles/services/LanguageProfileService.js', () => ({
	getLanguageProfileService: () => ({ getProfile: vi.fn(async () => null) })
}));

vi.mock('#lib/server/services/AlternateTitleService.js', () => ({
	fetchAndStoreSeriesAlternateTitles: vi.fn(async () => undefined)
}));

const libraryMock = vi.hoisted(() => ({
	owningLibrary: { id: 'lib' } as { id: string; defaultEpisodeOrdering?: string }
}));
vi.mock('#lib/server/library/LibraryEntityService.js', () => ({
	getLibraryEntityService: () => ({
		resolveOwningLibraryForRootFolder: vi.fn(async () => libraryMock.owningLibrary)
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

// No episode groups exist for this fixture, so the plan resolves to default
// TMDB ordering. getEpisodeGroups must be mocked even for that case: leaving it
// undefined makes resolveEpisodeOrderingPlan throw a TypeError that its catch-all
// swallows, so every test here would exercise the fallback path by accident
// rather than by intent.
const tmdbMock = vi.hoisted(() => ({
	tmdb: {
		getTVShow: vi.fn(),
		getSeason: vi.fn(),
		getEpisodeGroups: vi.fn(async (): Promise<{ results: object[] }> => ({ results: [] })),
		getEpisodeGroup: vi.fn()
	}
}));
vi.mock('#lib/server/tmdb.js', () => tmdbMock);

const tvmazeMock = vi.hoisted(() => ({
	lookupTvmazeShowId: vi.fn(async () => 555),
	getTvmazeEpisodes: vi.fn()
}));
vi.mock('#lib/server/providers/tvmaze.js', () => tvmazeMock);

const { addSeriesToLibrary } = await import('./add-series.js');
const { ValidationError } = await import('#lib/errors/index.js');

const SEASONS = [
	{ season_number: 1, episode_count: 2, name: 'S1', air_date: '2020-01-01' },
	{ season_number: 2, episode_count: 2, name: 'S2', air_date: '2021-01-01' }
];

/** What TMDB lists besides the two seasons: specials, which an episode group need not hold. */
const SPECIALS = { season_number: 0, episode_count: 3, name: 'Specials', air_date: '2019-01-01' };

const DETAILS = {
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
	seasons: SEASONS
};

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

const baseInput = {
	tmdbId: 77,
	rootFolderId: 'rftv',
	monitored: true,
	seasonFolder: true,
	seriesType: 'standard',
	monitorType: 'all',
	monitorNewItems: 'all',
	monitorSpecials: false,
	searchOnAdd: false,
	wantsSubtitles: true
} as const;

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
		.values({ id: 'rftv', name: 'Shows', path: '/shows', mediaType: 'tv' })
		.run();
	testDb.db
		.insert(libraries)
		.values({ id: 'lib', name: 'Shows', slug: 'shows', mediaType: 'tv' })
		.run();
	libraryAddMock.fetchSeriesDetails.mockReset().mockResolvedValue(DETAILS);
	tmdbMock.tmdb.getSeason
		.mockReset()
		.mockImplementation(async (_id: number, season: number) => seasonEpisodes(season));
});

function seasonRow(n: number) {
	return testDb.db
		.select()
		.from(seasons)
		.all()
		.find((s) => s.seasonNumber === n);
}

function monitoredEpisodeKeys() {
	return testDb.db
		.select()
		.from(episodes)
		.all()
		.filter((e) => e.monitored)
		.map((e) => `${e.seasonNumber}x${e.episodeNumber}`)
		.sort();
}

describe('addSeriesToLibrary', () => {
	it('creates the series, seasons, and episodes under default ordering', async () => {
		const result = await addSeriesToLibrary({ ...baseInput });
		expect(result.outcome).toBe('added');
		if (result.outcome !== 'added') return;
		expect(result.path).toBe('Test Show (2020)');
		expect(result.episodeCount).toBe(4);

		const rows = testDb.db.select().from(series).all();
		expect(rows).toHaveLength(1);
		expect(rows[0].tvdbId).toBe(4242);
		// monitorType 'all' monitors every non-special season and episode.
		expect(seasonRow(1)?.monitored).toBe(true);
		expect(seasonRow(2)?.monitored).toBe(true);
		const episodeRows = testDb.db.select().from(episodes).all();
		expect(episodeRows.filter((e) => e.monitored)).toHaveLength(4);
	});

	it('monitors exactly the picked episodes when monitoredEpisodes is given', async () => {
		await addSeriesToLibrary({
			...baseInput,
			monitorType: 'all',
			monitoredEpisodes: [{ seasonNumber: 1, episodeNumber: 2 }]
		});

		expect(seasonRow(1)?.monitored).toBe(true);
		expect(seasonRow(2)?.monitored).toBe(false);
		const episodeRows = testDb.db.select().from(episodes).all();
		const monitored = episodeRows.filter((e) => e.monitored);
		expect(monitored).toHaveLength(1);
		expect(monitored[0]).toMatchObject({ seasonNumber: 1, episodeNumber: 2 });
	});

	it('monitors every episode of explicitly selected seasons', async () => {
		await addSeriesToLibrary({ ...baseInput, monitorType: 'none', monitoredSeasons: [2] });

		expect(seasonRow(1)?.monitored).toBe(false);
		expect(seasonRow(2)?.monitored).toBe(true);
		const episodeRows = testDb.db.select().from(episodes).all();
		const monitored = episodeRows.filter((e) => e.monitored);
		expect(monitored).toHaveLength(2);
		expect(monitored.every((e) => e.seasonNumber === 2)).toBe(true);
	});

	it('monitors nothing when every season is unticked', async () => {
		await addSeriesToLibrary({ ...baseInput, monitorType: 'all', monitoredSeasons: [] });

		expect(testDb.db.select().from(seasons).all()).toHaveLength(2);
		expect(monitoredEpisodeKeys()).toEqual([]);
		expect(seasonRow(1)?.monitored).toBe(false);
	});

	it.each([
		{ monitorType: 'future', monitoredSeasons: [1, 2], expected: ['2x2'] },
		{ monitorType: 'recent', monitoredSeasons: [1, 2], expected: ['2x1', '2x2'] },
		{ monitorType: 'pilot', monitoredSeasons: [1, 2], expected: ['1x1'] },
		{ monitorType: 'future', monitoredSeasons: [1], expected: [] },
		{ monitorType: 'all', monitoredSeasons: [2], expected: ['2x1', '2x2'] }
	] as const)(
		'monitors the $monitorType episodes of the ticked seasons $monitoredSeasons',
		async ({ monitorType, monitoredSeasons, expected }) => {
			const inDays = (days: number) =>
				new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
			tmdbMock.tmdb.getSeason.mockImplementation(async (_id: number, season: number) => {
				const { episodes: listed } = seasonEpisodes(season);
				if (season === 2) {
					listed[0].air_date = inDays(-10);
					listed[1].air_date = inDays(10);
				}
				return { episodes: listed };
			});
			await addSeriesToLibrary({
				...baseInput,
				monitorType,
				monitoredSeasons: [...monitoredSeasons]
			});

			expect(monitoredEpisodeKeys()).toEqual(expected);
		}
	);

	it('monitors all picked-episode seasons even when they are not listed', async () => {
		await addSeriesToLibrary({
			...baseInput,
			monitoredEpisodes: [
				{ seasonNumber: 1, episodeNumber: 1 },
				{ seasonNumber: 2, episodeNumber: 1 }
			]
		});
		expect(seasonRow(1)?.monitored).toBe(true);
		expect(seasonRow(2)?.monitored).toBe(true);
		const episodeRows = testDb.db.select().from(episodes).all();
		expect(episodeRows.filter((e) => e.monitored)).toHaveLength(2);
	});

	describe('with another episode order', () => {
		/** The four episodes of the show as three parts. */
		beforeEach(() => {
			const [first, second] = [seasonEpisodes(1).episodes, seasonEpisodes(2).episodes];
			const group = { id: 'parts', name: 'Parts', type: 4, episode_count: 4, group_count: 3 };
			tmdbMock.tmdb.getEpisodeGroups.mockResolvedValueOnce({ results: [group] });
			tmdbMock.tmdb.getEpisodeGroup.mockResolvedValueOnce({
				...group,
				groups: [
					{ name: 'Part 1', episodes: first },
					{ name: 'Part 2', episodes: [second[0]] },
					{ name: 'Part 3', episodes: [second[1]] }
				]
			});
		});
		const monitored = () => ({
			seasons: [1, 2, 3].map((number) => seasonRow(number)?.monitored),
			episodes: testDb.db
				.select()
				.from(episodes)
				.all()
				.filter((episode) => episode.monitored)
				.map(({ seasonNumber, episodeNumber }) => `${seasonNumber}x${episodeNumber}`)
		});

		it('looks for nothing when nothing is to be monitored', async () => {
			await addSeriesToLibrary({ ...baseInput, monitorType: 'none' });
			expect(monitored()).toEqual({ seasons: [false, false, false], episodes: [] });
		});

		it('looks for the last season of that order', async () => {
			await addSeriesToLibrary({ ...baseInput, monitorType: 'lastSeason' });
			expect(monitored()).toEqual({ seasons: [false, false, true], episodes: ['3x1'] });
		});

		it('looks for the picked episodes', async () => {
			const monitoredEpisodes = [{ seasonNumber: 1, episodeNumber: 2 }];
			await addSeriesToLibrary({ ...baseInput, monitoredEpisodes });
			expect(monitored()).toEqual({ seasons: [true, false, false], episodes: ['1x2'] });
		});

		it('looks for everything when that order has none of the picked seasons', async () => {
			await addSeriesToLibrary({ ...baseInput, monitoredSeasons: [7] });
			expect(monitored().episodes).toHaveLength(4);
		});
	});

	describe('with a group that could be picked', () => {
		const group = { id: 'parts', name: 'Parts', type: 4, episode_count: 4, group_count: 2 };
		const offer = (episodes: object[][]) => {
			tmdbMock.tmdb.getEpisodeGroups.mockClear().mockResolvedValue({ results: [group] });
			tmdbMock.tmdb.getEpisodeGroup.mockResolvedValue({
				...group,
				groups: episodes.map((part, index) => ({ name: `Part ${index + 1}`, episodes: part }))
			});
		};
		afterEach(() => {
			tmdbMock.tmdb.getEpisodeGroups.mockResolvedValue({ results: [] });
			tmdbMock.tmdb.getEpisodeGroup.mockReset();
		});
		const stored = () => {
			const show = testDb.db.select().from(series).get()!;
			const numbers = testDb.db
				.select()
				.from(episodes)
				.all()
				.map(({ seasonNumber, episodeNumber }) => `${seasonNumber}x${episodeNumber}`)
				.sort();
			return { ordering: show.episodeOrdering, group: show.episodeGroupId, numbers };
		};
		const [first, second] = [seasonEpisodes(1).episodes, seasonEpisodes(2).episodes];

		it('takes a group that holds every regular episode and none of the specials', async () => {
			libraryAddMock.fetchSeriesDetails.mockResolvedValue({
				...DETAILS,
				seasons: [SPECIALS, ...SEASONS]
			});
			offer([first, [second[0]], [second[1]]]);

			await addSeriesToLibrary({ ...baseInput });

			expect(stored()).toEqual({
				ordering: 'tmdb_group',
				group: 'parts',
				numbers: ['1x1', '1x2', '2x1', '3x1']
			});
		});

		it('stays with the listing of TMDB when the group lacks an episode of it', async () => {
			offer([first, [second[0]]]);

			await addSeriesToLibrary({ ...baseInput });

			expect(stored()).toEqual({
				ordering: 'tmdb',
				group: null,
				numbers: ['1x1', '1x2', '2x1', '2x2']
			});
		});

		describe('for a caller that brings the numbers of its files along', () => {
			const airDates: Record<number, string> = {
				101: '2020-01-01',
				102: '2020-01-08',
				201: '2021-01-01',
				202: '2021-01-08'
			};
			const dated = (list: { id: number }[]) =>
				list.map((episode) => ({ ...episode, air_date: airDates[episode.id] }));
			const [one, two] = [dated(first), dated(second)];
			beforeEach(() => {
				tmdbMock.tmdb.getSeason.mockImplementation(async (_id: number, season: number) => ({
					episodes: season === 1 ? one : two
				}));
				mockLogger.warn.mockClear();
			});
			afterEach(() => {
				tmdbMock.tmdb.getSeason.mockImplementation(async (_id: number, season: number) =>
					seasonEpisodes(season)
				);
			});
			/** Adds the show with files numbered as in these seasons of TMDB episode ids. */
			const addWithFiles = (...seasonsOfFiles: number[][]) => addWith(seasonsOfFiles, () => true);
			const addWith = (seasonsOfFiles: number[][], hasFile: (id: number) => boolean) =>
				addSeriesToLibrary(
					{ ...baseInput },
					{
						folder: 'S/Show',
						fileEpisodes: seasonsOfFiles.flatMap((ids, season) =>
							ids.map((id, index) => ({
								seasonNumber: season + 1,
								episodeNumber: index + 1,
								airDate: airDates[id],
								hasFile: hasFile(id)
							}))
						)
					}
				);
			const tmdbIdOf = (seasonNumber: number, episodeNumber: number) =>
				testDb.db
					.select()
					.from(episodes)
					.all()
					.find((row) => row.seasonNumber === seasonNumber && row.episodeNumber === episodeNumber)
					?.tmdbId;
			const inTmdbOrder = {
				ordering: 'tmdb',
				group: null,
				numbers: ['1x1', '1x2', '2x1', '2x2']
			};
			const warnings = () =>
				mockLogger.warn.mock.calls.filter(([, text]) => String(text).includes('[SeriesAdd] TMDB'));
			const warned = () => warnings().length > 0;

			it('asks for no group when the listing of TMDB has their numbers', async () => {
				offer([first, [second[0]], [second[1]]]);

				await addWithFiles([101, 102], [201, 202]);

				expect(stored()).toEqual(inTmdbOrder);
				expect(tmdbMock.tmdb.getEpisodeGroups).not.toHaveBeenCalled();
				expect(warned()).toBe(false);
			});

			it('takes the group when only that has their numbers, and names the files to check', async () => {
				offer([[one[0]], [one[1], ...two]]);

				await addWithFiles([101], [102, 201, 202]);

				expect(stored()).toEqual({
					ordering: 'tmdb_group',
					group: 'parts',
					numbers: ['1x1', '2x1', '2x2', '2x3']
				});
				expect(tmdbIdOf(2, 1)).toBe(102);
				expect(warnings()).toEqual([
					[
						expect.objectContaining({
							ordering: { source: 'tmdb_group', groupId: 'parts' },
							files: ['S02E01', 'S02E02', 'S02E03']
						}),
						expect.any(String)
					]
				]);
			});

			it('warns when dates of other episodes at TMDB move a file it has right', async () => {
				// TMDB dates 102 and 201 as the files date 201 and 202.
				const wrongDates: Record<number, string> = { 102: airDates[201], 201: airDates[202] };
				const [wrongOne, wrongTwo] = [one, two].map((list) =>
					list.map((episode) => ({
						...episode,
						air_date: wrongDates[episode.id] ?? (episode.id === 202 ? null : episode.air_date)
					}))
				);
				tmdbMock.tmdb.getSeason.mockImplementation(async (_id: number, season: number) => ({
					episodes: season === 1 ? wrongOne : wrongTwo
				}));
				offer([[wrongOne[0]], [wrongOne[1], ...wrongTwo]]);

				await addWithFiles([101], [201, 202]);

				expect(tmdbIdOf(2, 1)).toBe(102);
				expect(warnings()).toEqual([
					[expect.objectContaining({ files: ['S02E01', 'S02E02'] }), expect.any(String)]
				]);
			});

			it('does not warn about a group that gives no file another episode', async () => {
				offer([[one[0]], [one[1], ...two]]);

				await addWith([[101], [102, 201, 202]], (id) => id === 101);

				expect(stored()).toMatchObject({ ordering: 'tmdb_group' });
				expect(warned()).toBe(false);
			});

			it('leaves a group with seasons of the same size but another sequence, and warns', async () => {
				offer([[one[1]], [one[0], ...two]]);

				await addWithFiles([101], [102, 201, 202]);

				expect(stored()).toEqual(inTmdbOrder);
				expect(warned()).toBe(true);
			});

			it('warns when there is no group at all', async () => {
				tmdbMock.tmdb.getEpisodeGroups.mockResolvedValue({ results: [] });

				await addWithFiles([101], [102, 201, 202]);

				expect(stored()).toEqual(inTmdbOrder);
				expect(warned()).toBe(true);
			});

			it('stays with the listing of TMDB when a season of it cannot be read', async () => {
				offer([[one[0]], [one[1], ...two]]);
				tmdbMock.tmdb.getSeason.mockImplementation(async (_id: number, season: number) => {
					if (season === 1) throw new Error('TMDB 500');
					return { episodes: two };
				});

				await addWithFiles([101], [102, 201, 202]);

				expect(stored()).toMatchObject({ ordering: 'tmdb', group: null });
				expect(tmdbMock.tmdb.getEpisodeGroups).not.toHaveBeenCalled();
			});

			it('does not warn about files when a show is added without any', async () => {
				tmdbMock.tmdb.getEpisodeGroups.mockResolvedValue({ results: [] });

				await addSeriesToLibrary({ ...baseInput });

				expect(stored()).toEqual(inTmdbOrder);
				expect(warned()).toBe(false);
			});
		});
	});

	it('keeps the folder the show already has', async () => {
		await addSeriesToLibrary({ ...baseInput }, { folder: 'S/Show' });

		expect(testDb.db.select().from(series).get()!.path).toBe('S/Show');
	});

	it('returns exists for a series already in the library', async () => {
		testDb.db
			.insert(series)
			.values({
				tmdbId: 77,
				title: 'Existing',
				path: 'Existing',
				libraryId: 'lib',
				rootFolderId: 'rftv'
			})
			.run();

		const result = await addSeriesToLibrary({ ...baseInput });
		expect(result).toEqual({ outcome: 'exists', seriesId: expect.any(String) });
		expect(libraryAddMock.fetchSeriesDetails).not.toHaveBeenCalled();
	});

	it('throws ValidationError for an unknown language profile', async () => {
		await expect(
			addSeriesToLibrary({
				...baseInput,
				languageProfileId: '00000000-0000-0000-0000-000000000000'
			})
		).rejects.toSatisfy((error: unknown) => {
			expect(error).toBeInstanceOf(ValidationError);
			return true;
		});
	});
});

/**
 * What the add dialog and requests do: a season or an episode is picked by its
 * number at TMDB, which has two seasons of two episodes here.
 */
describe('addSeriesToLibrary with a selection in the numbers of TMDB', () => {
	type Numbers = [season: number, episode: number];

	/** An episode group as the order: each part becomes a season. */
	function orderByGroup(parts: Numbers[][]) {
		const group = { id: 'parts', name: 'Parts', type: 1, episode_count: 4, group_count: 3 };
		tmdbMock.tmdb.getEpisodeGroups.mockResolvedValueOnce({ results: [group] });
		tmdbMock.tmdb.getEpisodeGroup.mockResolvedValueOnce({
			...group,
			groups: parts.map((part, index) => ({
				name: `Part ${index + 1}`,
				order: index + 1,
				episodes: part.map(([season_number, episode_number], order) => ({
					id: season_number * 100 + episode_number,
					name: `S${season_number}E${episode_number}`,
					season_number,
					episode_number,
					air_date: '2020-06-01',
					order
				}))
			}))
		});
	}

	/** The library orders by TVmaze, which gives the four episodes these numbers. */
	function orderByTvmaze(numbers: Numbers[]) {
		libraryMock.owningLibrary = { id: 'lib', defaultEpisodeOrdering: 'tvmaze' };
		tmdbMock.tmdb.getTVShow.mockResolvedValue({ id: 77, seasons: SEASONS });
		tvmazeMock.getTvmazeEpisodes.mockResolvedValue(
			numbers.map(([seasonNumber, episodeNumber]) => ({
				seasonNumber,
				episodeNumber,
				airDate: '2020-06-01'
			}))
		);
	}

	const add = (selection: {
		monitoredSeasons?: number[];
		monitoredEpisodes?: { seasonNumber: number; episodeNumber: number }[];
		searchOnAdd?: boolean;
	}) => addSeriesToLibrary({ ...baseInput, ...selection }, { selectionNumbering: 'tmdb' });

	/** In the numbers of the order the show is stored in. */
	const monitored = () => ({
		seasons: testDb.db
			.select()
			.from(seasons)
			.all()
			.filter((season) => season.monitored)
			.map((season) => season.seasonNumber)
			.sort(),
		episodes: testDb.db
			.select()
			.from(episodes)
			.all()
			.filter((episode) => episode.monitored)
			.map(({ seasonNumber, episodeNumber }) => `${seasonNumber}x${episodeNumber}`)
			.sort()
	});

	afterEach(() => {
		libraryMock.owningLibrary = { id: 'lib' };
		libraryAddMock.triggerSeriesSearch.mockClear();
	});

	// The second season of TMDB is stored as the seasons 2 and 3.
	describe.each([
		{
			order: 'an episode group',
			arrange: () =>
				orderByGroup([
					[
						[1, 1],
						[1, 2]
					],
					[[2, 1]],
					[[2, 2]]
				])
		},
		{
			order: 'the order of TVmaze',
			arrange: () =>
				orderByTvmaze([
					[1, 1],
					[1, 2],
					[2, 1],
					[3, 1]
				])
		}
	])('and $order', ({ arrange }) => {
		beforeEach(arrange);

		it('looks for everything when every season is picked', async () => {
			await add({ monitoredSeasons: [1, 2] });
			expect(monitored()).toEqual({ seasons: [1, 2, 3], episodes: ['1x1', '1x2', '2x1', '3x1'] });
		});

		it('looks for the episodes of a picked season, whichever season has them', async () => {
			await add({ monitoredSeasons: [2] });
			expect(monitored()).toEqual({ seasons: [2, 3], episodes: ['2x1', '3x1'] });
		});

		it('looks for the picked episode only', async () => {
			await add({ monitoredEpisodes: [{ seasonNumber: 2, episodeNumber: 2 }] });
			expect(monitored()).toEqual({ seasons: [3], episodes: ['3x1'] });
		});

		it('looks for nothing when only this order has a season of that number', async () => {
			await add({ monitoredSeasons: [3] });
			expect(monitored()).toEqual({ seasons: [], episodes: [] });
		});
	});

	it('looks for a part of a season that holds more than the picked one', async () => {
		orderByTvmaze([
			[1, 1],
			[1, 2],
			[1, 3],
			[1, 4]
		]);
		await add({ monitoredSeasons: [2] });
		expect(monitored()).toEqual({ seasons: [1], episodes: ['1x3', '1x4'] });
	});

	it('leaves out a special that this order has in a season', async () => {
		orderByGroup([
			[
				[1, 1],
				[0, 1],
				[1, 2]
			],
			[
				[2, 1],
				[2, 2]
			]
		]);
		await add({ monitoredSeasons: [1, 2] });
		expect(monitored()).toEqual({ seasons: [1, 2], episodes: ['1x1', '1x3', '2x1', '2x2'] });
	});

	it('looks for an episode that this order has among the specials', async () => {
		orderByGroup([
			[
				[0, 1],
				[1, 1]
			],
			[
				[1, 2],
				[2, 1],
				[2, 2]
			]
		]);
		await add({ monitoredSeasons: [1, 2] });
		expect(monitored()).toEqual({ seasons: [0, 1], episodes: ['0x2', '1x1', '1x2', '1x3'] });
	});

	it('does not search the whole show when this order has nothing of the selection', async () => {
		// The group holds every regular episode and none of the specials, which
		// are what is picked.
		libraryAddMock.fetchSeriesDetails.mockResolvedValue({
			...DETAILS,
			seasons: [SPECIALS, ...SEASONS]
		});
		orderByGroup([
			[
				[1, 1],
				[1, 2]
			],
			[
				[2, 1],
				[2, 2]
			]
		]);
		const result = await add({ monitoredSeasons: [0], searchOnAdd: true });
		expect(monitored()).toEqual({ seasons: [], episodes: [] });
		expect(libraryAddMock.triggerSeriesSearch).not.toHaveBeenCalled();
		expect(result).toMatchObject({
			searchTriggered: false,
			searchWarning: expect.stringContaining('None of the selected episodes')
		});
	});

	it('does not search the whole show when the selection is only among the specials', async () => {
		orderByGroup([
			[
				[0, 1],
				[1, 1]
			],
			[
				[1, 2],
				[2, 1],
				[2, 2]
			]
		]);
		const result = await add({
			monitoredEpisodes: [{ seasonNumber: 1, episodeNumber: 1 }],
			searchOnAdd: true
		});
		expect(monitored()).toEqual({ seasons: [0], episodes: ['0x2'] });
		expect(libraryAddMock.triggerSeriesSearch).not.toHaveBeenCalled();
		expect(result).toMatchObject({
			searchTriggered: false,
			searchWarning: expect.stringContaining('are specials in the episode order')
		});
	});

	it('searches when it has', async () => {
		orderByGroup([[[1, 1]], [[1, 2]]]);
		await add({ monitoredSeasons: [1], searchOnAdd: true });
		expect(libraryAddMock.triggerSeriesSearch).toHaveBeenCalledTimes(1);
	});
});
