import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import {
	clearTestDb,
	createTestDb,
	destroyTestDb,
	type TestDatabase
} from '../../../test/db-helper';
import {
	blocklist,
	customFormats,
	delayProfiles,
	downloadClients,
	monitoringSettings,
	movies,
	namingSettings,
	rootFolders,
	scoringProfiles,
	series
} from '#lib/server/db/schema.js';
import type { ArrImportRequest } from '#lib/shared/arr-import.js';

const testDb: TestDatabase = createTestDb();

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	},
	get sqlite() {
		return testDb.sqlite;
	}
}));

const add = vi.hoisted(() => ({ movie: vi.fn(), series: vi.fn() }));
vi.mock('#lib/server/library/add/add-movie.js', () => ({ addMovieToLibrary: add.movie }));
vi.mock('#lib/server/library/add/add-series.js', () => ({ addSeriesToLibrary: add.series }));

const enqueueRootFolderScan = vi.hoisted(() => vi.fn(() => ({ id: 'job' })));
vi.mock('#lib/server/library/jobs/LibraryJobService.js', () => ({
	libraryJobService: { enqueueRootFolderScan }
}));
vi.mock('#lib/server/library/library-watcher.js', () => ({
	libraryWatcherService: { watchFolder: async () => {}, unwatchFolder: async () => {} }
}));
const tmdb = vi.hoisted(() => ({ isConfigured: vi.fn(), findByExternalId: vi.fn() }));
vi.mock('#lib/server/tmdb.js', () => ({ tmdb }));

const { ArrImportService, monitoringOf } = await import('./ArrImportService.js');
const { namingSettingsService } =
	await import('#lib/server/library/naming/NamingSettingsService.js');
const { blocklistService } = await import('#lib/server/blocklist/BlocklistService.js');

const BLOCKLIST = (page: number) =>
	`blocklist?page=${page}&pageSize=1000&sortKey=date&sortDirection=ascending`;

const field = (name: string, value: unknown) => ({ name, value });

describe('ArrImportService', () => {
	let root: string;
	let service: InstanceType<typeof ArrImportService>;
	/** What the app answers, by path. */
	let answers: Record<string, unknown>;
	/** Where the app sends requests on to. */
	let redirect: string | null;
	let asked: string[];

	afterAll(() => destroyTestDb(testDb));

	beforeEach(async () => {
		clearTestDb(testDb);
		testDb.db.delete(monitoringSettings).run();
		testDb.db.delete(blocklist).run();
		testDb.db.delete(delayProfiles).run();
		testDb.db.delete(namingSettings).run();
		namingSettingsService.invalidateCache();
		add.movie.mockReset().mockResolvedValue({ outcome: 'added' });
		add.series.mockReset().mockResolvedValue({ outcome: 'added' });
		enqueueRootFolderScan.mockClear();
		tmdb.isConfigured.mockReset().mockResolvedValue(true);
		tmdb.findByExternalId.mockReset();
		root = await mkdtemp(join(tmpdir(), 'cinephage-arr-'));
		service = new ArrImportService();
		redirect = null;
		asked = [];
		answers = {
			'system/status': { appName: 'Radarr', version: '6.0.4' },
			rootfolder: [{ path: '/movies/' }],
			remotepathmapping: [],
			language: [{ id: 2, name: 'French' }],
			downloadclient: [
				{
					id: 1,
					name: 'qBit',
					enable: true,
					priority: 1,
					implementation: 'QBittorrent',
					fields: [
						field('host', 'qbit'),
						field('port', 8080),
						field('password', '********'),
						field('movieCategory', 'radarr')
					]
				},
				{
					id: 2,
					name: 'Hole',
					enable: true,
					priority: 1,
					implementation: 'TorrentBlackhole',
					fields: []
				}
			],
			customformat: [
				{
					id: 10,
					name: 'VFF',
					specifications: [
						{
							name: 'VFF',
							implementation: 'ReleaseTitleSpecification',
							required: true,
							negate: false,
							fields: [field('value', '\\bVFF\\b')]
						}
					]
				},
				{
					id: 11,
					name: 'Freeleech',
					specifications: [
						{
							name: 'FL',
							implementation: 'IndexerFlagSpecification',
							required: true,
							negate: false,
							fields: [field('value', 1)]
						}
					]
				}
			],
			qualityprofile: [
				{
					id: 4,
					name: 'HD-1080p',
					upgradeAllowed: true,
					cutoff: 7,
					items: [
						{
							allowed: true,
							quality: { id: 7, name: 'Bluray-1080p', source: 'bluray', resolution: 1080 }
						}
					],
					minFormatScore: 0,
					cutoffFormatScore: 0,
					formatItems: [
						{ format: 10, name: 'VFF', score: 200 },
						{ format: 11, name: 'Freeleech', score: 50 }
					]
				}
			],
			movie: [
				{
					id: 1,
					title: 'Alien',
					path: '/movies/Alien (1979)',
					tmdbId: 348,
					qualityProfileId: 4,
					monitored: false,
					minimumAvailability: 'inCinemas'
				},
				{
					id: 2,
					title: 'Elsewhere',
					path: '/other/Elsewhere (2000)',
					tmdbId: 99,
					qualityProfileId: 4,
					monitored: true
				}
			]
		};
		vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
			asked.push(input);
			if (redirect) {
				// What fetch does with a redirect by itself: ask there, with the same headers.
				if (init.redirect !== 'manual') asked.push(redirect);
				return new Response('', { status: 302, headers: { Location: redirect } });
			}
			const key = new Headers(init.headers).get('X-Api-Key');
			if (key !== 'key') return new Response('', { status: 401 });
			const path = input.replace('http://arr:7878/api/v3/', '');
			const answer = answers[path];
			if (answer instanceof Response) return answer;
			return path in answers ? Response.json(answer) : new Response('', { status: 404 });
		});
	});

	afterEach(async () => {
		vi.unstubAllGlobals();
		await rm(root, { recursive: true, force: true });
	});

	const request = (picked: Partial<ArrImportRequest> = {}): ArrImportRequest => ({
		url: 'http://arr:7878/',
		apiKey: 'key',
		folders: [],
		clients: [],
		profiles: [],
		naming: [],
		delays: [],
		blocklist: false,
		titles: false,
		...picked
	});

	async function run(picked: Partial<ArrImportRequest>) {
		await service.start(request(picked));
		await vi.waitFor(() => expect(service.getStatus().running).toBe(false));
		return service.getStatus();
	}

	it('shows what can be imported, and what cannot', async () => {
		testDb.db
			.insert(movies)
			.values({ tmdbId: 99, title: 'Elsewhere', path: 'Elsewhere (2000)' })
			.run();

		expect(await service.preview(request())).toEqual({
			app: 'radarr',
			version: '6.0.4',
			folders: [{ path: '/movies/', titles: 1, exists: false }],
			clients: [
				{
					id: 1,
					name: 'qBit',
					implementation: 'QBittorrent',
					address: 'qbit:8080',
					status: 'new',
					needsSecret: true
				},
				{
					id: 2,
					name: 'Hole',
					implementation: 'TorrentBlackhole',
					address: '',
					status: 'unsupported',
					needsSecret: false
				}
			],
			profiles: [
				{
					id: 4,
					name: 'HD-1080p',
					titles: 2,
					exists: false,
					formats: 1,
					skippedFormats: [{ name: 'Freeleech', issue: 'condition' }]
				}
			],
			// An app without these answers is an old one: the rest can still be imported.
			renames: true,
			naming: [],
			delays: [],
			blocklist: { total: 0, known: 0 },
			titles: { total: 2, existing: 1 }
		});
	});

	it('adds the folder, the profile and the titles, then scans', async () => {
		const target = join(root, 'films');
		await mkdir(target);

		const { report, done, total } = await run({
			folders: [{ path: '/movies/', target }],
			clients: [{ id: 1, secret: 'secret' }],
			profiles: [4],
			titles: true
		});

		expect(report).toEqual({
			formats: 1,
			profiles: 1,
			clients: 1,
			folders: 1,
			titles: 1,
			existingTitles: 0,
			naming: 0,
			delays: 0,
			blocked: 0,
			skippedBlocks: 0,
			problems: []
		});
		expect([done, total]).toEqual([1, 1]);
		const folder = testDb.db.select().from(rootFolders).get()!;
		const profile = testDb.db
			.select()
			.from(scoringProfiles)
			.where(eq(scoringProfiles.name, 'HD-1080p'))
			.get()!;
		const format = testDb.db.select().from(customFormats).get()!;
		expect(folder).toMatchObject({ path: target, name: 'films', mediaType: 'movie' });
		expect(profile.formatScores).toMatchObject({ [format.id]: 200 });
		expect(testDb.db.select().from(downloadClients).get()).toMatchObject({
			name: 'qBit',
			movieCategory: 'radarr'
		});
		expect(add.movie).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				tmdbId: 348,
				rootFolderId: folder.id,
				scoringProfileId: profile.id,
				monitored: false,
				minimumAvailability: 'inCinemas',
				searchOnAdd: false
			}),
			{ folder: 'Alien (1979)' }
		);
		// One scan, once the titles are there to match the files to.
		expect(enqueueRootFolderScan).toHaveBeenCalledExactlyOnceWith(folder.id);
		expect(enqueueRootFolderScan.mock.invocationCallOrder[0]).toBeGreaterThan(
			add.movie.mock.invocationCallOrder[0]
		);
	});

	it('changes nothing the second time', async () => {
		const target = join(root, 'films');
		await mkdir(target);
		const picked = {
			folders: [{ path: '/movies/', target }],
			clients: [{ id: 1, secret: 'secret' }],
			profiles: [4],
			titles: true
		};
		await run(picked);
		testDb.db.insert(movies).values({ tmdbId: 348, title: 'Alien', path: 'Alien (1979)' }).run();
		add.movie.mockClear();

		const { report } = await run(picked);

		expect(report).toMatchObject({ formats: 0, profiles: 0, folders: 0, titles: 0 });
		expect(report).toMatchObject({ existingTitles: 1, problems: [] });
		expect(testDb.db.select().from(downloadClients).all()).toHaveLength(1);
		expect(add.movie).not.toHaveBeenCalled();
	});

	it('reports a title or a folder that fails, and goes on', async () => {
		const target = join(root, 'films');
		await mkdir(target);
		(answers.movie as unknown[]).push({
			id: 3,
			title: 'Dune',
			path: '/movies/Dune (2021)',
			tmdbId: 438631,
			qualityProfileId: 4,
			monitored: true
		});
		add.movie.mockRejectedValueOnce(new Error('TMDB has no such movie'));
		answers.rootfolder = [{ path: '/movies/' }, { path: '/gone' }];

		const { report, error } = await run({
			folders: [
				{ path: '/movies/', target },
				{ path: '/gone', target: join(root, 'gone') }
			],
			titles: true
		});

		expect(error).toBeNull();
		expect(report).toMatchObject({ folders: 1, titles: 1 });
		expect(report?.problems.map(({ name }) => name)).toEqual([join(root, 'gone'), 'Alien']);
	});

	const movie = (id: number, title: string, hasFile: boolean) => ({
		id,
		title,
		path: `/movies/${title}`,
		tmdbId: id,
		qualityProfileId: 4,
		monitored: true,
		hasFile
	});

	it('does not add titles whose files are elsewhere', async () => {
		answers.movie = [movie(1, 'Alien', true), movie(2, 'Dune', true), movie(3, 'Heat', false)];
		const target = join(root, 'typo');
		await mkdir(target);

		const { report } = await run({ folders: [{ path: '/movies/', target }], titles: true });

		expect(report).toMatchObject({ folders: 0, titles: 0 });
		expect(report?.problems).toEqual([
			{ name: target, reason: expect.stringContaining('check the path') }
		]);
		expect(add.movie).not.toHaveBeenCalled();
		expect(testDb.db.select().from(rootFolders).all()).toEqual([]);
	});

	it('leaves out a title that lost its folder, but not one that never had a file', async () => {
		answers.movie = [movie(1, 'Alien', true), movie(2, 'Dune', true), movie(3, 'Heat', false)];
		const target = join(root, 'films');
		await mkdir(join(target, 'Alien'), { recursive: true });

		const { report } = await run({ folders: [{ path: '/movies/', target }], titles: true });

		expect(report?.problems.map(({ name }) => name)).toEqual(['Dune']);
		expect(add.movie.mock.calls.map(([input]) => input.tmdbId).sort()).toEqual([1, 3]);
	});

	it('does not take the API key along to another address, and says which one it is', async () => {
		redirect = 'https://elsewhere.test/radarr/api/v3/system/status';
		await expect(service.preview(request())).rejects.toThrow('https://elsewhere.test/radarr.');
		expect(asked).toEqual(['http://arr:7878/api/v3/system/status']);
	});

	it('imports shows with the episodes Sonarr looks for', async () => {
		const target = join(root, 'tv');
		await mkdir(target);
		answers['system/status'] = { appName: 'Sonarr', version: '4.0.0' };
		answers.rootfolder = [{ path: 'D:\\TV' }];
		answers.series = [
			{
				id: 5,
				title: 'Show',
				path: 'D:\\TV\\S\\Show',
				tvdbId: 777,
				qualityProfileId: 4,
				monitored: true,
				seriesType: 'anime',
				seasonFolder: false,
				monitorNewItems: 'none'
			}
		];
		answers['episode?seriesId=5'] = [
			{ seasonNumber: 1, episodeNumber: 1, airDate: '2020-01-01', monitored: false },
			{ seasonNumber: 1, episodeNumber: 2, airDate: '2020-01-08', monitored: true }
		];
		tmdb.findByExternalId.mockResolvedValue({ tv_results: [{ id: 500 }] });

		const { report } = await run({ folders: [{ path: 'D:\\TV', target }], titles: true });

		expect(report).toMatchObject({ titles: 1, problems: [] });
		expect(testDb.db.select().from(rootFolders).get()).toMatchObject({
			mediaType: 'tv',
			mediaSubType: 'anime'
		});
		expect(add.series).toHaveBeenCalledWith(
			expect.objectContaining({
				tmdbId: 500,
				seriesType: 'anime',
				seasonFolder: false,
				monitorNewItems: 'none',
				monitoredEpisodes: [{ seasonNumber: 1, episodeNumber: 2 }]
			}),
			// An episode group has to have the episodes under the numbers of Sonarr.
			{ folder: 'S/Show', fileEpisodes: answers['episode?seriesId=5'] }
		);
	});

	it('refuses a wrong key, a second import at the same time, and titles without TMDB', async () => {
		await expect(service.preview({ ...request(), apiKey: 'wrong' })).rejects.toThrow('API key');
		await expect(service.start({ ...request(), apiKey: 'wrong' })).rejects.toThrow('API key');
		expect(service.getStatus().running).toBe(false);

		const first = service.start(request());
		await expect(service.start(request())).rejects.toThrow('already running');
		await first;
		await vi.waitFor(() => expect(service.getStatus().running).toBe(false));

		tmdb.isConfigured.mockResolvedValue(false);
		await expect(service.start(request({ titles: true }))).rejects.toThrow('TMDB');
	});

	describe('naming, delay profiles and blocklist', () => {
		const delay = (id: number, order: number, tags: number[], torrentDelay: number) => ({
			id,
			enableUsenet: true,
			enableTorrent: true,
			preferredProtocol: 'torrent',
			usenetDelay: 30,
			torrentDelay,
			bypassIfHighestQuality: false,
			bypassIfAboveCustomFormatScore: true,
			minimumCustomFormatScore: 100,
			order,
			tags
		});
		const block = (movieId: number, sourceTitle: string) => ({
			movieId,
			sourceTitle,
			quality: {
				quality: {
					id: 7,
					name: 'Bluray-1080p',
					source: 'bluray',
					resolution: 1080,
					modifier: 'none'
				}
			},
			date: '2020-05-01T10:00:00Z',
			protocol: 'torrent',
			indexer: 'Somewhere',
			message: 'Failed'
		});
		const addMovie = (tmdbId: number, title: string, delayProfileId?: string) =>
			testDb.db
				.insert(movies)
				.values({ tmdbId, title, path: title, delayProfileId })
				.returning()
				.get();
		const delayOf = (id: string) =>
			testDb.db.select().from(movies).where(eq(movies.id, id)).get()?.delayProfileId;

		beforeEach(() => {
			answers.tag = [{ id: 1, label: 'wait' }];
			answers.delayprofile = [delay(1, 2147483647, [], 0), delay(2, 1, [1], 120)];
			answers['config/naming'] = {
				renameMovies: false,
				replaceIllegalCharacters: true,
				colonReplacementFormat: 'dash',
				standardMovieFormat: '{Movie Title} {[Custom Formats]}{[Quality Title]}',
				movieFolderFormat: '{Original Title}'
			};
			answers[BLOCKLIST(1)] = {
				totalRecords: 3,
				records: [block(1, 'Alien.1979-BAD'), block(1, 'Alien.1979-BAD')]
			};
			answers[BLOCKLIST(2)] = { totalRecords: 3, records: [block(2, 'Elsewhere.2000-BAD')] };
			(answers.movie as Record<string, unknown>[])[1].tags = [1];
		});

		it('shows what each becomes, and why some do not come along', async () => {
			addMovie(348, 'Alien');
			const preview = await service.preview(request());

			expect(preview.renames).toBe(false);
			expect(
				preview.naming.map(({ key, target, status, dropped }) => [key, target, status, dropped])
			).toEqual([
				['movieFolderFormat', null, 'unsupported', ['Original Title']],
				['movieFileFormat', '{Title} {[{Quality}]}', 'new', ['Custom Formats']],
				['colonReplacement', 'dash', 'new', []]
			]);
			expect(preview.delays).toEqual([
				{
					id: 2,
					name: 'Radarr: wait',
					usenetDelay: 30,
					torrentDelay: 120,
					titles: 1,
					exists: false,
					issues: ['preferred', 'score']
				},
				expect.objectContaining({ id: 1, name: 'Radarr', titles: 1, issues: ['score'] })
			]);
			expect(preview.blocklist).toEqual({ total: 3, known: 2 });
		});

		it('changes only the naming that was picked', async () => {
			const before = await namingSettingsService.getConfig();
			// The folder format has no equivalent: asking for it anyway does nothing.
			const { report } = await run({ naming: ['movieFileFormat', 'movieFolderFormat'] });

			expect(report).toMatchObject({ naming: 1, problems: [] });
			expect(await namingSettingsService.getConfig()).toEqual({
				...before,
				movieFileFormat: '{Title} {[{Quality}]}'
			});
			expect((await run({ naming: ['movieFileFormat'] })).report?.naming).toBe(0);
		});

		it('gives the delay profiles to the titles the app uses them for', async () => {
			const alien = addMovie(348, 'Alien');
			const elsewhere = addMovie(99, 'Elsewhere');
			const unknown = addMovie(5, 'Not in Radarr');

			const { report } = await run({ delays: [2, 1] });

			expect(report).toMatchObject({ delays: 2, problems: [] });
			const profiles = testDb.db
				.select()
				.from(delayProfiles)
				.orderBy(delayProfiles.sortOrder)
				.all();
			// The first one goes for every title without one: it has to be the general one.
			expect(profiles).toMatchObject([
				{ name: 'Radarr', torrentDelay: 0, usenetDelay: 30, preferredProtocol: 'torrent' },
				{
					name: 'Radarr: wait',
					torrentDelay: 120,
					// A preferred protocol never waits here.
					preferredProtocol: null,
					bypassIfAboveScore: null
				}
			]);
			expect(delayOf(alien.id)).toBe(profiles[0].id);
			expect(delayOf(elsewhere.id)).toBe(profiles[1].id);
			expect(delayOf(unknown.id)).toBeNull();

			expect((await run({ delays: [2, 1] })).report?.delays).toBe(0);
			expect(testDb.db.select().from(delayProfiles).all()).toHaveLength(2);
		});

		it('keeps the delay profile a title has', async () => {
			const own = testDb.db.insert(delayProfiles).values({ name: 'Mine' }).returning().get();
			const alien = addMovie(348, 'Alien', own.id);

			await run({ delays: [1] });

			expect(delayOf(alien.id)).toBe(own.id);
		});

		it('does not let a profile for a few titles become the one for all', async () => {
			addMovie(99, 'Elsewhere');
			const { report } = await run({ delays: [2] });

			expect(report).toMatchObject({ delays: 0, problems: [{ name: 'Radarr: wait' }] });
			expect(testDb.db.select().from(delayProfiles).all()).toEqual([]);
		});

		it('blocks the releases of the titles in the library, from every page, once', async () => {
			const alien = addMovie(348, 'Alien');
			const { report } = await run({ blocklist: true });

			expect(report).toMatchObject({ blocked: 1, skippedBlocks: 1, problems: [] });
			expect(testDb.db.select().from(blocklist).all()).toMatchObject([
				{
					sourceTitle: 'Alien.1979-BAD',
					movieId: alien.id,
					reason: 'manual',
					message: 'Imported from Radarr - Somewhere - Failed',
					quality: { resolution: '1080p', source: 'bluray' },
					protocol: 'torrent',
					createdAt: '2020-05-01T10:00:00.000Z',
					expiresAt: null
				}
			]);
			expect(
				await blocklistService.isBlocklisted(
					{ title: 'Alien.1979-BAD', indexerId: 'any' },
					{ movieId: alien.id }
				)
			).toMatchObject({ blocked: true });

			expect((await run({ blocklist: true })).report).toMatchObject({ blocked: 0 });
			expect(testDb.db.select().from(blocklist).all()).toHaveLength(1);
		});

		it('blocks releases of titles the same import adds', async () => {
			const target = join(root, 'films');
			await mkdir(target);
			add.movie.mockImplementation(async ({ tmdbId }) => {
				addMovie(tmdbId, 'Alien');
				return { outcome: 'added' };
			});
			const { report } = await run({
				folders: [{ path: '/movies/', target }],
				blocklist: true,
				titles: true
			});
			expect(report).toMatchObject({ titles: 1, blocked: 1, skippedBlocks: 1 });
		});

		it('finds shows by their TVDB id', async () => {
			answers['system/status'] = { appName: 'Sonarr', version: '4.0.0' };
			answers.series = [{ id: 5, title: 'Show', path: '/tv/Show', tvdbId: 777 }];
			answers.delayprofile = [delay(1, 1, [], 60)];
			answers[BLOCKLIST(1)] = {
				totalRecords: 1,
				records: [{ seriesId: 5, sourceTitle: 'Show.S01-BAD', date: 'never' }]
			};
			const show = testDb.db
				.insert(series)
				.values({ tmdbId: 500, tvdbId: 777, title: 'Show', path: 'Show' })
				.returning()
				.get();

			const { report } = await run({ delays: [1], blocklist: true });

			expect(report).toMatchObject({ delays: 1, blocked: 1, skippedBlocks: 0, problems: [] });
			const [profile] = testDb.db.select().from(delayProfiles).all();
			expect(profile.name).toBe('Sonarr');
			expect(testDb.db.select().from(blocklist).get()).toMatchObject({ seriesId: show.id });
			expect(
				testDb.db.select().from(series).where(eq(series.id, show.id)).get()?.delayProfileId
			).toBe(profile.id);
		});

		it('says what stopped it, and keeps what was done before', async () => {
			answers[BLOCKLIST(2)] = new Response('', { status: 500 });
			const { report, error } = await run({ naming: ['movieFileFormat'], blocklist: true });

			expect(error).toContain('HTTP 500');
			expect(report).toMatchObject({ naming: 1, blocked: 0 });
			expect(testDb.db.select().from(blocklist).all()).toEqual([]);
		});
	});
});

describe('monitoringOf', () => {
	const episode = (seasonNumber: number, episodeNumber: number, monitored: boolean) => ({
		seasonNumber,
		episodeNumber,
		monitored
	});

	it('says it short when all or none of the episodes are looked for', () => {
		expect(monitoringOf([episode(0, 1, false), episode(1, 1, true)])).toEqual({
			monitorType: 'all',
			monitorSpecials: false
		});
		expect(monitoringOf([episode(0, 1, true), episode(1, 1, true)])).toEqual({
			monitorType: 'all',
			monitorSpecials: true
		});
		expect(monitoringOf([episode(1, 1, false)])).toEqual({ monitorType: 'none' });
	});
});
