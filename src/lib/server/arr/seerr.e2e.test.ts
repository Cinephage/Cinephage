/**
 * Replays what Seerr 3.5.2 sent (see `src/test/fixtures/seerr-requests.ts`)
 * against the route handlers and a real database. The order of the calls and
 * their bodies are Seerr's; of the answers, the fields it reads are checked.
 * TMDB and the searches are mocked.
 *
 * The flows are the ones the documentation lists as supported.
 */

import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { callArrRoute, loadArrRoutes } from '../../../test/arr-routes.js';
import { createTestDb, type TestDatabase } from '../../../test/db-helper.js';
import { seerrRequests, type RecordedRequest } from '../../../test/fixtures/seerr-requests.js';
import {
	arrIdMappings,
	downloadClients,
	downloadQueue,
	episodeFiles,
	episodes,
	libraries,
	movies,
	rootFolders,
	scoringProfiles,
	seasons,
	series,
	settings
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

const searchForMissingEpisodes = vi.fn();
const searchForMovie = vi.fn();
vi.mock('#lib/server/library/searchOnAdd/index.js', () => ({
	searchOnAdd: { searchForMissingEpisodes, searchForMovie }
}));

const triggerMovieSearch = vi.fn();
const triggerSeriesSearch = vi.fn();
vi.mock('#lib/server/library/LibraryAddService.js', async (importOriginal) => ({
	...(await importOriginal<typeof import('#lib/server/library/LibraryAddService.js')>()),
	triggerMovieSearch: (params: unknown) => triggerMovieSearch(params),
	triggerSeriesSearch: (params: unknown) => triggerSeriesSearch(params)
}));
vi.mock('#lib/server/library/LibraryEntityService.js', () => ({
	getLibraryEntityService: () => ({
		resolveOwningLibraryForRootFolder: async () => ({ id: 'lib', qualityProfileId: null })
	})
}));
vi.mock('#lib/server/services/AlternateTitleService.js', async (importOriginal) => ({
	...(await importOriginal<typeof import('#lib/server/services/AlternateTitleService.js')>()),
	fetchAndStoreMovieAlternateTitles: async () => undefined,
	fetchAndStoreSeriesAlternateTitles: async () => undefined
}));

const MOVIE = { tmdbId: 10331, title: 'Night of the Living Dead', date: '1968-10-04' };
const UNMONITORED = { tmdbId: 961, title: 'The General', date: '1926-12-25' };
const FILMS = [
	MOVIE,
	UNMONITORED,
	{ tmdbId: 19, title: 'Metropolis', date: '1927-01-10' },
	{ tmdbId: 3082, title: 'Modern Times', date: '1936-02-05' },
	{ tmdbId: 901, title: 'City Lights', date: '1931-02-01' }
];
/** With the number of episodes of each season, from the specials on. */
const SHOWS = [
	{ tmdbId: 2490, tvdbId: 79216, name: 'The IT Crowd', seasons: [2, 6, 6, 6, 6] },
	{ tmdbId: 30991, tvdbId: 76885, name: 'Cowboy Bebop', seasons: [3, 26] }
];

vi.mock('#lib/server/tmdb.js', () => {
	const show = (id: number) => SHOWS.find(({ tmdbId }) => tmdbId === id)!;
	const asResult = ({ tmdbId, name }: (typeof SHOWS)[number]) => ({
		id: tmdbId,
		name,
		original_name: name,
		first_air_date: '2006-02-03',
		genre_ids: []
	});
	return {
		tmdb: {
			getMovie: async (id: number) => {
				const { title, date } = FILMS.find(({ tmdbId }) => tmdbId === id)!;
				return { id, title, original_title: title, release_date: date, genres: [] };
			},
			getMovieExternalIds: async () => ({ imdb_id: null }),
			findByExternalId: async (id: string) => ({
				tv_results: SHOWS.filter(({ tvdbId }) => String(tvdbId) === id).map(asResult)
			}),
			getTVShow: async (id: number) => ({
				...asResult(show(id)),
				status: 'Ended',
				genres: [],
				seasons: show(id).seasons.map((episode_count, season_number) => ({
					season_number,
					episode_count
				}))
			}),
			getTvExternalIds: async (id: number) => ({ imdb_id: null, tvdb_id: show(id).tvdbId }),
			getSeason: async (id: number, season: number) => ({
				episodes: Array.from({ length: show(id).seasons[season] }, (_, i) => ({
					id: id * 1000 + season * 100 + i,
					season_number: season,
					episode_number: i + 1,
					name: `Episode ${i + 1}`,
					air_date: `200${season}-01-0${(i % 9) + 1}`
				}))
			}),
			getEpisodeGroups: async () => ({ results: [] })
		}
	};
});

// Loaded here, so that no test waits for them.
await loadArrRoutes();

/** What the placeholders of the recording stand for. */
interface Ids {
	media?: number;
	profile?: number;
	tag?: number;
	episodes?: number[];
}

function fill(value: unknown, ids: Ids): unknown {
	if (typeof value === 'string') {
		const whole = /^\{(\w+)\}$/.exec(value);
		if (whole) return ids[whole[1] as keyof Ids];
		return value.replace('{media}', String(ids.media));
	}
	if (Array.isArray(value)) return value.map((entry) => fill(entry, ids));
	if (value && typeof value === 'object') {
		return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, fill(entry, ids)]));
	}
	return value;
}

/* eslint-disable @typescript-eslint/no-explicit-any -- JSON of the API under test */
async function send(
	request: RecordedRequest,
	ids: Ids = {}
): Promise<{ status: number; body: any }> {
	const response = await callArrRoute(fill(request.path, ids) as string, {
		role: 'admin',
		method: request.method,
		headers: { 'x-api-key': 'the-key' },
		...(request.body && { body: JSON.stringify(fill(request.body, ids)) })
	});
	return { status: response.status, body: await response.json() };
}

/** Sends a recorded flow whose steps all have to succeed, and returns the answers. */
async function replay(requests: RecordedRequest[], ids: Ids = {}): Promise<any[]> {
	const answers = [];
	for (const request of requests) {
		const { status, body } = await send(request, ids);
		expect([200, 201], `${request.method} ${request.path}: ${status}`).toContain(status);
		answers.push(body);
	}
	return answers;
}
/* eslint-enable @typescript-eslint/no-explicit-any */

const profileId = async (name = 'Balanced') => {
	const [, , , , , profiles] = await replay(seerrRequests.connect);
	return profiles.find((profile: { name: string }) => profile.name === name).id as number;
};

const movieRow = (tmdbId: number) =>
	testDb.db.select().from(movies).where(eq(movies.tmdbId, tmdbId)).get();
const monitoredSeasons = () =>
	testDb.db
		.select()
		.from(seasons)
		.where(eq(seasons.monitored, true))
		.all()
		.map((season) => season.seasonNumber)
		.sort();
const monitoredEpisodes = (season: number) =>
	testDb.db
		.select()
		.from(episodes)
		.where(eq(episodes.seasonNumber, season))
		.all()
		.filter((episode) => episode.monitored).length;

/** Requests the movie, and returns the id Seerr keeps for it. */
async function requestMovie(): Promise<number> {
	const [found, added] = await replay(seerrRequests.movieRequest, { profile: await profileId() });
	expect(found[0]).toMatchObject({ tmdbId: MOVIE.tmdbId, hasFile: false });
	expect(found[0].id ?? 0).toBe(0);
	return added.id;
}

async function requestSeries(): Promise<number> {
	const [, added] = await replay(seerrRequests.seriesRequest, { profile: await profileId() });
	return added.id;
}

beforeEach(() => {
	const { db } = testDb;
	for (const table of [
		downloadQueue,
		episodeFiles,
		episodes,
		seasons,
		series,
		movies,
		libraries,
		rootFolders,
		downloadClients,
		arrIdMappings
	]) {
		db.delete(table).run();
	}
	vi.clearAllMocks();
	searchForMissingEpisodes.mockResolvedValue({ results: [], summary: {} });
	searchForMovie.mockResolvedValue({ success: false });
	triggerMovieSearch.mockResolvedValue({ triggered: true });
	triggerSeriesSearch.mockResolvedValue({ triggered: true });

	db.insert(scoringProfiles)
		.values([
			{ id: 'balanced', name: 'Balanced' },
			{ id: 'streamer', name: 'Streamer' }
		])
		.onConflictDoNothing()
		.run();
	db.insert(settings)
		.values({ key: 'arr_compat_enabled', value: 'true' })
		.onConflictDoNothing()
		.run();
	db.insert(rootFolders)
		.values([
			{ id: 'rf-tv', name: 'TV', path: '/tv', mediaType: 'tv' },
			{ id: 'rf-movies', name: 'Movies', path: '/movies', mediaType: 'movie' },
			{ id: 'rf-movies-2', name: 'Movies 2', path: '/movies-2', mediaType: 'movie' }
		])
		.run();
	db.insert(libraries).values({ id: 'lib', name: 'All', slug: 'all', mediaType: 'tv' }).run();
	db.insert(downloadClients)
		.values({ id: 'client', name: 'qb', implementation: 'qbittorrent', host: 'x', port: 1 })
		.run();
});

describe('the connection', () => {
	it('gives the profiles, folders and tags Seerr offers', async () => {
		const [radarr, profiles, folders, tags, sonarr, , tvFolders] = await replay(
			seerrRequests.connect
		);
		expect(radarr.appName).toBe('Radarr');
		expect(sonarr.appName).toBe('Sonarr');
		// Below 4, Seerr asks for the language profiles as well.
		expect(Number(sonarr.version.split('.')[0])).not.toBeNaN();
		expect(profiles).toContainEqual(
			expect.objectContaining({ id: expect.any(Number), name: 'Balanced' })
		);
		expect(folders.map((folder: { path: string }) => folder.path)).toEqual([
			'/movies',
			'/movies-2'
		]);
		expect(tvFolders).toMatchObject([{ id: expect.any(Number), path: '/tv' }]);
		expect(tags).toEqual([]);
	});
});

describe('a movie request', () => {
	it('adds the movie, monitored, and searches for it', async () => {
		const id = await requestMovie();
		expect(id).toBeGreaterThan(0);
		expect(movieRow(MOVIE.tmdbId)).toMatchObject({ monitored: true, rootFolderId: 'rf-movies' });
		expect(triggerMovieSearch).toHaveBeenCalledTimes(1);
	});

	it('uses the profile and the folder picked in Seerr', async () => {
		await replay(seerrRequests.chosenProfileAndFolder, { profile: await profileId('Streamer') });
		expect(movieRow(19)).toMatchObject({
			scoringProfileId: 'streamer',
			rootFolderId: 'rf-movies-2'
		});
	});

	it('does not search when Seerr is set not to', async () => {
		await replay(seerrRequests.withoutSearch, { profile: await profileId() });
		expect(movieRow(3082)?.monitored).toBe(true);
		expect(triggerMovieSearch).not.toHaveBeenCalled();
	});

	it('fails for a folder Cinephage does not have, and adds nothing', async () => {
		const [lookup, add] = seerrRequests.refusedFolder;
		const ids = { profile: await profileId() };
		await replay([lookup], ids);
		expect((await send(add, ids)).status).toBe(400);
		expect(movieRow(901)).toBeUndefined();
	});

	it('monitors a movie that is there already but not monitored, and searches for it', async () => {
		testDb.db
			.insert(movies)
			.values({
				id: 'm',
				tmdbId: UNMONITORED.tmdbId,
				title: UNMONITORED.title,
				path: 'The General (1926)',
				rootFolderId: 'rf-movies',
				releaseDate: UNMONITORED.date,
				monitored: false
			})
			.run();
		const [lookup, ...rest] = seerrRequests.unmonitoredMovie;
		const [[found]] = await replay([lookup]);
		expect(found).toMatchObject({ monitored: false, hasFile: false, tags: [] });
		const [updated] = await replay(rest, { media: found.id, profile: await profileId() });
		// Seerr takes the request for failed without the first, and searches only with the second.
		expect(updated).toMatchObject({ id: found.id, monitored: true, isAvailable: true });
		expect(testDb.db.select().from(movies).all()).toHaveLength(1);
		expect(movieRow(UNMONITORED.tmdbId)?.monitored).toBe(true);
		await vi.waitFor(() =>
			expect(searchForMovie).toHaveBeenCalledWith(expect.objectContaining({ movieId: 'm' }))
		);
	});
});

describe('a series request', () => {
	it('adds the series with only the requested season monitored', async () => {
		expect(await requestSeries()).toBeGreaterThan(0);
		expect(monitoredSeasons()).toEqual([1]);
		expect([0, 1, 2, 3, 4].map(monitoredEpisodes)).toEqual([0, 6, 0, 0, 0]);
		expect(triggerSeriesSearch).toHaveBeenCalledTimes(1);
	});

	it('adds an anime as such', async () => {
		await replay(seerrRequests.animeRequest, { profile: await profileId() });
		expect(testDb.db.select().from(series).get()).toMatchObject({
			tmdbId: 30991,
			seriesType: 'anime'
		});
	});

	it('takes a further season without touching the others', async () => {
		const media = await requestSeries();
		const [lookup] = seerrRequests.furtherSeason;
		const [[found]] = await replay([lookup]);
		expect(found).toMatchObject({ id: media, monitored: true, tags: [] });
		expect(found.seasons.map((season: { monitored: boolean }) => season.monitored)).toEqual([
			false,
			true,
			false,
			false,
			false
		]);
		await replay(seerrRequests.furtherSeason, { media, profile: await profileId() });
		expect(monitoredSeasons()).toEqual([1, 2]);
		expect([0, 1, 2, 3, 4].map(monitoredEpisodes)).toEqual([0, 6, 6, 0, 0]);
		const show = testDb.db.select().from(series).get()!;
		await vi.waitFor(() => expect(searchForMissingEpisodes).toHaveBeenCalledWith(show.id));
	});

	it('monitors the episodes of a requested season that were switched off', async () => {
		const media = await requestSeries();
		const { db } = testDb;
		db.update(seasons).set({ monitored: true }).where(eq(seasons.seasonNumber, 3)).run();
		const [lookup, update, list, monitor, search] = seerrRequests.unmonitoredEpisodes;
		const ids: Ids = { media, profile: await profileId() };
		const [, , found] = await replay([lookup, update, list], ids);
		ids.episodes = found
			.filter((episode: { seasonNumber: number }) => episode.seasonNumber === 3)
			.map((episode: { id: number }) => episode.id);
		expect(ids.episodes).toHaveLength(6);
		await replay([monitor, search], ids);
		expect(monitoredEpisodes(3)).toBe(6);
		expect(monitoredEpisodes(4)).toBe(0);
	});
});

describe('requests with the name of the user as a tag', () => {
	it('create the tag once and are accepted with it', async () => {
		const profile = await profileId();
		const [tags, create, ...add] = seerrRequests.taggedMovie;
		const [, tag] = await replay([tags, create]);
		expect(tag).toMatchObject({ id: expect.any(Number), label: '2-viewer' });
		await replay(add, { profile, tag: tag.id });
		const [known] = await replay(seerrRequests.taggedSeries, { profile, tag: tag.id });
		expect(known).toEqual([tag]);
		expect(monitoredSeasons()).toEqual([1]);
	});
});

describe('the follow-up', () => {
	it('shows the downloads of the movie and of the series', async () => {
		const movieId = await requestMovie();
		const seriesId = await requestSeries();
		const download = { downloadClientId: 'client', size: 1000, progress: '0.4', eta: 60 };
		testDb.db
			.insert(downloadQueue)
			.values([
				{
					...download,
					downloadId: 'a',
					title: 'Movie.Release',
					movieId: movieRow(MOVIE.tmdbId)!.id,
					status: 'downloading'
				},
				{
					...download,
					downloadId: 'b',
					title: 'Show.S01',
					seriesId: testDb.db.select().from(series).get()!.id,
					status: 'downloading'
				}
			])
			.run();
		const answers = await replay(seerrRequests.downloads);
		const lists = answers.filter((answer) => 'records' in answer).map((answer) => answer.records);
		const progress = {
			size: 1000,
			sizeleft: 600,
			status: 'downloading',
			estimatedCompletionTime: expect.any(String)
		};
		expect(lists).toHaveLength(2);
		expect(lists.flat()).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ ...progress, movieId, title: 'Movie.Release', downloadId: 'a' }),
				expect.objectContaining({ ...progress, seriesId, title: 'Show.S01', downloadId: 'b' })
			])
		);
	});

	it('tells what is available, per season, and what is gone', async () => {
		const movieId = await requestMovie();
		const seriesId = await requestSeries();
		const read = async () => {
			const [[movie], [show]] = await replay(seerrRequests.scan);
			return {
				movie,
				seasons: show.seasons.map(
					(season: { statistics: { episodeFileCount: number; totalEpisodeCount: number } }) => [
						season.statistics.episodeFileCount,
						season.statistics.totalEpisodeCount
					]
				)
			};
		};
		const before = await read();
		expect(before.movie).toMatchObject({
			id: movieId,
			tmdbId: MOVIE.tmdbId,
			titleSlug: String(MOVIE.tmdbId),
			monitored: true,
			hasFile: false
		});
		expect(before.seasons[1]).toEqual([0, 6]);

		const { db } = testDb;
		db.update(movies).set({ hasFile: true }).run();
		const show = db.select().from(series).get()!;
		for (const episode of db.select().from(episodes).where(eq(episodes.seasonNumber, 1)).all()) {
			db.update(episodes).set({ hasFile: true }).where(eq(episodes.id, episode.id)).run();
			db.insert(episodeFiles)
				.values({
					id: `f-${episode.id}`,
					seriesId: show.id,
					seasonNumber: 1,
					relativePath: `${episode.episodeNumber}.mkv`,
					episodeIds: [episode.id]
				})
				.run();
		}
		const after = await read();
		expect(after.movie.hasFile).toBe(true);
		expect(after.seasons.slice(1, 3)).toEqual([
			[6, 6],
			[0, 6]
		]);

		const [movieCheck, seriesCheck] = seerrRequests.availabilityCheck;
		expect((await send(movieCheck, { media: movieId })).body.hasFile).toBe(true);
		const checked = await send(seriesCheck, { media: seriesId });
		expect(checked.body.statistics.episodeFileCount).toBe(6);
		// Seerr takes only a 404 for "deleted"; anything else leaves the title as it was.
		db.delete(movies).run();
		db.delete(series).run();
		expect((await send(movieCheck, { media: movieId })).status).toBe(404);
		expect((await send(seriesCheck, { media: seriesId })).status).toBe(404);
	});
});

describe('removal from Seerr', () => {
	// Files are deleted for real here, so never below the folders of the recording.
	let disk: string;
	beforeEach(() => {
		disk = mkdtempSync(join(tmpdir(), 'seerr-removal-'));
	});
	afterEach(() => rmSync(disk, { recursive: true, force: true }));

	it('removes the movie, then the series, with their files', async () => {
		const movieId = await requestMovie();
		const seriesId = await requestSeries();
		const { db } = testDb;
		for (const id of ['rf-movies', 'rf-tv']) {
			mkdirSync(join(disk, id));
			db.update(rootFolders)
				.set({ path: join(disk, id) })
				.where(eq(rootFolders.id, id))
				.run();
		}
		const file = (path: string) => join(disk, path, 'file.mkv');
		const paths = [
			join('rf-movies', movieRow(MOVIE.tmdbId)!.path),
			join('rf-tv', db.select().from(series).get()!.path)
		];
		for (const path of paths) {
			mkdirSync(join(disk, path));
			writeFileSync(file(path), 'x');
		}

		const [movieLookup, movieRemoval, seriesLookup, seriesRemoval] = seerrRequests.removal;
		const [[movie], [show]] = await replay([movieLookup, seriesLookup]);
		expect([movie.id, show.id]).toEqual([movieId, seriesId]);
		await replay([movieRemoval], { media: movieId });
		expect(db.select().from(movies).all()).toEqual([]);
		expect(db.select().from(series).all()).toHaveLength(1);
		expect(paths.map((path) => existsSync(file(path)))).toEqual([false, true]);
		await replay([seriesRemoval], { media: seriesId });
		expect(db.select().from(series).all()).toEqual([]);
		expect(existsSync(file(paths[1]))).toBe(false);
		expect(['rf-movies', 'rf-tv'].map((id) => existsSync(join(disk, id)))).toEqual([true, true]);
	});
});
