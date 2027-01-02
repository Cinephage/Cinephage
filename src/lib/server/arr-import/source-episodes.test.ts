import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	clearTestDb,
	createTestDb,
	destroyTestDb,
	type TestDatabase
} from '../../../test/db-helper';
import { eq } from 'drizzle-orm';
import { episodes, libraries, monitoringSettings, seasons, series } from '#lib/server/db/schema.js';

const testDb: TestDatabase = createTestDb();

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	},
	get sqlite() {
		return testDb.sqlite;
	}
}));
vi.mock('#lib/server/library/jobs/LibraryJobService.js', () => ({
	libraryJobService: { enqueueRootFolderScan: () => ({ id: 'job' }) }
}));
vi.mock('#lib/server/library/library-watcher.js', () => ({
	libraryWatcherService: { watchFolder: async () => {}, unwatchFolder: async () => {} }
}));
vi.mock('#lib/server/services/AlternateTitleService.js', () => ({
	fetchAndStoreSeriesAlternateTitles: async () => {}
}));
const tmdb = vi.hoisted(() => ({
	isConfigured: async () => true,
	getTVShow: vi.fn(),
	getTvExternalIds: vi.fn(),
	getSeason: vi.fn(),
	getEpisodeGroups: vi.fn(),
	getEpisodeGroup: vi.fn()
}));
vi.mock('#lib/server/tmdb.js', () => ({ tmdb }));
const tvmaze = vi.hoisted(() => ({
	lookupTvmazeShowId: vi.fn(async () => 555),
	getTvmazeEpisodes: vi.fn()
}));
vi.mock('#lib/server/providers/tvmaze.js', () => tvmaze);

const { ArrImportService } = await import('./ArrImportService.js');

const AIRED = '2020-06-01';
const UPCOMING = '2999-01-01';

describe('the monitored episodes of an imported show', () => {
	let root: string;
	let monitorNewItems: string;
	/** The seasons in Sonarr whose flag is not on. */
	let sourceFlags: Record<number, boolean | undefined>;

	afterAll(() => destroyTestDb(testDb));

	beforeEach(async () => {
		clearTestDb(testDb);
		monitorNewItems = 'all';
		sourceFlags = {};
		testDb.db.delete(monitoringSettings).run();
		root = await mkdtemp(join(tmpdir(), 'cinephage-arr-'));
		await mkdir(join(root, 'Show'));
		tmdb.getEpisodeGroups.mockReset().mockResolvedValue({ results: [] });
		tmdb.getEpisodeGroup.mockReset();
		tmdb.getTvExternalIds.mockReset().mockResolvedValue({ imdb_id: null, tvdb_id: null });
	});

	afterEach(async () => {
		vi.unstubAllGlobals();
		await rm(root, { recursive: true, force: true });
	});

	/** The air dates of each season at TMDB, in the order of the episodes. */
	function atTmdb(show: Record<number, (string | null)[]>) {
		const numbers = Object.keys(show).map(Number);
		tmdb.getTVShow.mockResolvedValue({
			name: 'Show',
			seasons: numbers.map((season_number) => ({
				season_number,
				name: `S${season_number}`,
				episode_count: show[season_number].length
			}))
		});
		tmdb.getSeason.mockImplementation(async (_id: number, season_number: number) => ({
			episodes: show[season_number].map((air_date, index) => ({
				id: season_number * 100 + index + 1,
				season_number,
				episode_number: index + 1,
				name: 'Episode',
				air_date
			}))
		}));
	}

	/** Imports a show with these episodes, "1x2" for a monitored one and "-1x2" for another. */
	async function importShow(...source: string[]) {
		const sourceEpisodes = source.map((episode) => {
			const [seasonNumber, episodeNumber] = episode.replace('-', '').split('x').map(Number);
			return { seasonNumber, episodeNumber, monitored: !episode.startsWith('-') };
		});
		const sourceSeasons = new Set([
			...sourceEpisodes.map(({ seasonNumber }) => seasonNumber),
			...Object.keys(sourceFlags).map(Number)
		]);
		const answers: Record<string, unknown> = {
			'system/status': { appName: 'Sonarr', version: '4.0.0' },
			rootfolder: [{ path: '/tv' }],
			series: [
				{
					id: 5,
					title: 'Show',
					path: '/tv/Show',
					tmdbId: 500,
					qualityProfileId: 4,
					monitored: true,
					seriesType: 'standard',
					seasonFolder: true,
					monitorNewItems,
					seasons: [...sourceSeasons].map((seasonNumber) => ({
						seasonNumber,
						monitored: seasonNumber in sourceFlags ? sourceFlags[seasonNumber] : true
					}))
				}
			],
			'episode?seriesId=5': sourceEpisodes
		};
		vi.stubGlobal('fetch', async (input: string) => {
			const path = input.replace('http://arr:8989/api/v3/', '');
			return Response.json(answers[path] ?? []);
		});
		const service = new ArrImportService();
		await service.start({
			url: 'http://arr:8989',
			apiKey: 'key',
			folders: [{ path: '/tv', target: root }],
			clients: [],
			profiles: [],
			naming: [],
			delays: [],
			blocklist: false,
			titles: true
		});
		await vi.waitFor(() => expect(service.getStatus().running).toBe(false));
		return service.getStatus().report!;
	}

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

	it('are those of Sonarr when TMDB has more', async () => {
		atTmdb({ 1: [AIRED, AIRED, AIRED], 2: [AIRED], 3: [AIRED, AIRED] });
		const report = await importShow('1x1', '1x2', '2x1');

		expect(monitored()).toEqual({ seasons: [1, 2], episodes: ['1x1', '1x2', '2x1'] });
		expect(report).toMatchObject({ titles: 1, unknownEpisodes: 3, problems: [] });
		expect(testDb.db.select().from(series).get()).toMatchObject({
			monitored: true,
			monitorNewItems: 'all',
			monitorSpecials: false
		});
	});

	it('are all of them when both have the same', async () => {
		atTmdb({ 0: [AIRED], 1: [AIRED, AIRED] });
		const report = await importShow('-0x1', '1x1', '1x2');

		expect(monitored()).toEqual({ seasons: [1], episodes: ['1x1', '1x2'] });
		expect(report).toMatchObject({ titles: 1, problems: [] });
		expect(report.unknownEpisodes).toBeUndefined();
	});

	it('leave out what Sonarr does not monitor', async () => {
		atTmdb({ 1: [AIRED, AIRED], 2: [AIRED, AIRED], 3: [AIRED] });
		await importShow('1x1', '-1x2', '-2x1', '-2x2');

		expect(monitored()).toEqual({ seasons: [1], episodes: ['1x1'] });
	});

	it('include the specials Sonarr monitors, and no others', async () => {
		atTmdb({ 0: [AIRED, AIRED], 1: [AIRED] });
		await importShow('0x1', '1x1');

		expect(monitored()).toEqual({ seasons: [0, 1], episodes: ['0x1', '1x1'] });
	});

	it('include upcoming ones, except those Sonarr has and does not monitor', async () => {
		atTmdb({ 1: [AIRED, UPCOMING, UPCOMING] });
		await importShow('1x1', '1x2', '-1x3');

		expect(monitored()).toEqual({ seasons: [1], episodes: ['1x1', '1x2'] });
	});

	describe('when TMDB lists what is to come before Sonarr does', () => {
		/** The next episode, one without a date and the first of an announced season. */
		beforeEach(() => atTmdb({ 1: [AIRED, AIRED, UPCOMING, null], 2: [UPCOMING] }));

		it('include it when new items are monitored', async () => {
			const report = await importShow('1x1');

			expect(monitored()).toEqual({ seasons: [1, 2], episodes: ['1x1', '1x3', '1x4', '2x1'] });
			expect(report).toMatchObject({ unknownEpisodes: 1, problems: [] });
		});

		it('leave it out when they are not', async () => {
			monitorNewItems = 'none';
			const report = await importShow('1x1');

			expect(monitored()).toEqual({ seasons: [1], episodes: ['1x1'] });
			expect(report).toMatchObject({ unknownEpisodes: 4, problems: [] });
		});
	});

	describe('when Sonarr monitors only some of its episodes', () => {
		/** The second season runs, the third is announced, the fourth has no episodes yet. */
		beforeEach(() => {
			atTmdb({ 0: [null], 1: [AIRED, UPCOMING], 2: [AIRED, UPCOMING, null], 3: [UPCOMING], 4: [] });
			sourceFlags = { 1: false };
		});

		it('include what is to come in the seasons it monitors and in new ones', async () => {
			const report = await importShow('-1x1', '2x1');

			expect(monitored()).toEqual({ seasons: [2, 3, 4], episodes: ['2x1', '2x2', '2x3', '3x1'] });
			expect(report).toMatchObject({ titles: 1, problems: [] });
		});

		it('leave that out when new items are not monitored', async () => {
			monitorNewItems = 'none';
			await importShow('-1x1', '2x1');

			expect(monitored()).toEqual({ seasons: [2], episodes: ['2x1'] });
		});

		it('leave out what is to come in a season Sonarr has without a flag', async () => {
			sourceFlags = { 1: undefined };
			await importShow('-1x1', '2x1');

			expect(monitored().episodes).toEqual(['2x1', '2x2', '2x3', '3x1']);
		});

		it('are none when it monitors none', async () => {
			await importShow('-1x1', '-2x1');

			expect(monitored()).toEqual({ seasons: [], episodes: [] });
		});
	});

	it('are only new ones, with a problem, when TMDB lists none of those Sonarr monitors', async () => {
		atTmdb({ 1: [AIRED, AIRED, AIRED, AIRED], 3: [UPCOMING] });
		const report = await importShow('-1x1', '-1x2', '2x1', '2x2');

		expect(monitored()).toEqual({ seasons: [3], episodes: ['3x1'] });
		expect(report).toMatchObject({
			titles: 1,
			problems: [{ name: 'Show', reason: expect.stringContaining('none that have aired') }]
		});
	});

	it('leave a season off that is off in Sonarr and has no episodes yet', async () => {
		atTmdb({ 1: [AIRED], 2: [] });
		sourceFlags = { 2: false };
		await importShow('1x1');

		expect(monitored()).toEqual({ seasons: [1], episodes: ['1x1'] });
	});

	it('are none, with a problem, when only the specials have the same numbers', async () => {
		atTmdb({ 0: [AIRED], 1: [AIRED] });
		const report = await importShow('-0x1', '2020x1');

		expect(monitored()).toEqual({ seasons: [], episodes: [] });
		expect(report.problems).toHaveLength(1);
	});

	it('are those with the same number when Sonarr has other seasons', async () => {
		atTmdb({ 1: [AIRED, AIRED, AIRED, AIRED] });
		const report = await importShow('1x1', '1x2', '2x1', '2x2');

		expect(monitored()).toEqual({ seasons: [1], episodes: ['1x1', '1x2'] });
		expect(report).toMatchObject({ unknownEpisodes: 2, problems: [] });
	});

	it('stay as they are for a show that has not aired', async () => {
		atTmdb({ 1: [UPCOMING, null] });
		const report = await importShow('7x1');

		expect(monitored()).toEqual({ seasons: [1], episodes: ['1x1', '1x2'] });
		expect(report).toMatchObject({ titles: 1, problems: [] });
		expect(report.unknownEpisodes).toBeUndefined();
	});

	it('are none when no number matches, upcoming ones neither', async () => {
		atTmdb({ 1: [AIRED, UPCOMING] });
		const report = await importShow('7x1');

		expect(monitored()).toEqual({ seasons: [], episodes: [] });
		expect(report.problems).toHaveLength(1);
	});

	it('are upcoming ones only when Sonarr monitors no others', async () => {
		atTmdb({ 1: [AIRED], 2: [UPCOMING] });
		const report = await importShow('-1x1', '2x1');

		expect(monitored()).toEqual({ seasons: [2], episodes: ['2x1'] });
		expect(report.problems).toEqual([]);
	});

	it('leave a season without episodes ready for new ones', async () => {
		atTmdb({ 1: [AIRED, AIRED], 2: [] });
		await importShow('1x1');

		expect(monitored()).toEqual({ seasons: [1, 2], episodes: ['1x1'] });
	});

	describe('in another episode order', () => {
		/**
		 * Season 1 of TMDB as two seasons: the library orders by TVmaze, which
		 * has its two episodes as 1x1 and 2x1. An import gets no episode group,
		 * so the order of the library is the only other order it can have.
		 */
		const orderOfLibrary = (order: 'tmdb' | 'tvmaze') =>
			testDb.db
				.update(libraries)
				.set({ defaultEpisodeOrdering: order })
				.where(eq(libraries.mediaType, 'tv'))
				.run();

		beforeEach(() => {
			atTmdb({ 1: [AIRED, AIRED] });
			tmdb.getTvExternalIds.mockResolvedValue({ imdb_id: null, tvdb_id: 9000 });
			tvmaze.getTvmazeEpisodes.mockReset().mockResolvedValue([
				{ seasonNumber: 1, episodeNumber: 1, airDate: AIRED },
				{ seasonNumber: 2, episodeNumber: 1, airDate: AIRED }
			]);
			orderOfLibrary('tvmaze');
		});
		afterEach(() => {
			orderOfLibrary('tmdb');
		});

		it('are found by the numbers of that order', async () => {
			await importShow('-1x1', '2x1');
			expect(monitored()).toEqual({ seasons: [2], episodes: ['2x1'] });
		});

		it.each([
			{ monitors: 'all', source: ['7x1', '7x2'] },
			{ monitors: 'some', source: ['7x1', '-7x2'] }
		])('are none when it has no number Sonarr monitors ($monitors)', async ({ source }) => {
			const report = await importShow(...source);

			expect(monitored()).toEqual({ seasons: [], episodes: [] });
			expect(report).toMatchObject({
				titles: 1,
				problems: [
					{ name: 'Show', reason: expect.stringContaining('none of the episodes Sonarr monitors') }
				]
			});
		});
	});
});
