/**
 * Replays, against the route handlers and a real database, what a
 * request app with typed structs does to have a movie, a series or further
 * seasons of one downloaded, and how it follows them until they are on disk.
 * `submit*` and `check*` take the steps of its client in the same order, and
 * every answer is read the way a typed client decodes it into the client's structs.
 * TMDB and the searches are mocked.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { createTestDb, type TestDatabase } from '../../../test/db-helper.js';
import {
	arrIdMappings,
	downloadClients,
	downloadQueue,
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
const searchForEpisode = vi.fn();
vi.mock('#lib/server/library/searchOnAdd/index.js', () => ({
	searchOnAdd: { searchForMissingEpisodes, searchForEpisode }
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
vi.mock('#lib/server/services/AlternateTitleService.js', () => ({
	fetchAndStoreMovieAlternateTitles: async () => undefined,
	fetchAndStoreSeriesAlternateTitles: async () => undefined
}));

const MOVIE = 550;
const SHOW = 77;
const TVDB = 4242;
/** Air dates per season. Season 3 is on air: one episode is dated ahead, one not at all. */
const AIR_DATES: Record<number, (string | null)[]> = {
	0: ['2020-06-01', null],
	1: ['2020-01-01', '2020-01-08'],
	2: ['2021-01-01', '2021-01-08', '2021-01-15'],
	3: ['2022-01-01', '2022-01-08', '2999-01-01', null]
};
vi.mock('#lib/server/tmdb.js', () => ({
	tmdb: {
		getMovie: async (id: number) => ({
			id,
			title: 'Movie',
			original_title: 'Movie',
			release_date: '2020-05-05',
			genres: [],
			vote_average: 7.5
		}),
		getMovieExternalIds: async () => ({ imdb_id: 'tt1' }),
		findByExternalId: async () => ({ tv_results: [{ id: SHOW }] }),
		getTVShow: async (id: number) => ({
			id,
			name: 'Show',
			original_name: 'Show',
			first_air_date: '2020-01-01',
			status: 'Returning Series',
			genres: [],
			seasons: Object.entries(AIR_DATES).map(([number, dates]) => ({
				season_number: Number(number),
				episode_count: dates.length
			}))
		}),
		getTvExternalIds: async () => ({ imdb_id: 'tt2', tvdb_id: TVDB }),
		getSeason: async (_id: number, season: number) => ({
			episodes: AIR_DATES[season].map((air_date, i) => ({
				id: season * 100 + i,
				season_number: season,
				episode_number: i + 1,
				name: `Episode ${i + 1}`,
				air_date
			}))
		}),
		getEpisodeGroups: async () => ({ results: [] })
	}
}));

type Handler = (event: never) => Response | Promise<Response>;
type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
type Routes = [string, () => Promise<unknown>][];

const S = '/api/sonarr/api/v3';
const R = '/api/radarr/api/v3';
const API = '../../../routes/api';
const COMPAT_ROUTES: Routes = [
	[
		`${S}/config/downloadclient`,
		() => import(`${API}/sonarr/api/v3/config/downloadclient/+server.js`)
	],
	[`${S}/series/lookup`, () => import(`${API}/sonarr/api/v3/series/lookup/+server.js`)],
	[`${S}/series/:id`, () => import(`${API}/sonarr/api/v3/series/[id]/+server.js`)],
	[`${S}/series`, () => import(`${API}/sonarr/api/v3/series/+server.js`)],
	[`${S}/episode/monitor`, () => import(`${API}/sonarr/api/v3/episode/monitor/+server.js`)],
	[`${S}/episode`, () => import(`${API}/sonarr/api/v3/episode/+server.js`)],
	[`${S}/queue/details`, () => import(`${API}/sonarr/api/v3/queue/details/+server.js`)],
	[`${S}/command`, () => import(`${API}/sonarr/api/v3/command/+server.js`)],
	[`${S}/rootfolder`, () => import(`${API}/sonarr/api/v3/rootfolder/+server.js`)],
	[`${S}/qualityprofile`, () => import(`${API}/sonarr/api/v3/qualityprofile/+server.js`)],
	[`${S}/tag`, () => import(`${API}/sonarr/api/v3/tag/+server.js`)],
	[`${S}/system/status`, () => import(`${API}/sonarr/api/v3/system/status/+server.js`)],
	[
		`${R}/config/downloadclient`,
		() => import(`${API}/radarr/api/v3/config/downloadclient/+server.js`)
	],
	[`${R}/movie/lookup/tmdb`, () => import(`${API}/radarr/api/v3/movie/lookup/tmdb/+server.js`)],
	[`${R}/movie/:id`, () => import(`${API}/radarr/api/v3/movie/[id]/+server.js`)],
	[`${R}/movie`, () => import(`${API}/radarr/api/v3/movie/+server.js`)],
	[`${R}/queue/details`, () => import(`${API}/radarr/api/v3/queue/details/+server.js`)],
	[`${R}/rootfolder`, () => import(`${API}/radarr/api/v3/rootfolder/+server.js`)],
	[`${R}/qualityprofile`, () => import(`${API}/radarr/api/v3/qualityprofile/+server.js`)],
	[`${R}/tag`, () => import(`${API}/radarr/api/v3/tag/+server.js`)],
	[`${R}/system/status`, () => import(`${API}/radarr/api/v3/system/status/+server.js`)]
];
/** Cinephage's own routes, which the compat routes call through event.fetch. */
const INTERNAL_ROUTES: Routes = [
	['/api/library/movies', () => import(`${API}/library/movies/+server.js`)],
	['/api/library/series/:id', () => import(`${API}/library/series/[id]/+server.js`)],
	['/api/library/series', () => import(`${API}/library/series/+server.js`)],
	['/api/library/seasons/:id', () => import(`${API}/library/seasons/[id]/+server.js`)],
	['/api/library/episodes/batch', () => import(`${API}/library/episodes/batch/+server.js`)]
];
// Loaded here, so that no test waits for them.
await Promise.all([...COMPAT_ROUTES, ...INTERNAL_ROUTES].map(([, load]) => load()));

let role = 'admin';

/** One request, matched and answered as SvelteKit would. */
async function dispatch(routes: Routes, target: string, init: RequestInit = {}): Promise<Response> {
	const url = new URL(target, 'http://localhost');
	for (const [pattern, load] of routes) {
		const names = [...pattern.matchAll(/:(\w+)/g)].map((match) => match[1]);
		const match = new RegExp(`^${pattern.replace(/:\w+/g, '([^/]+)')}$`).exec(url.pathname);
		if (!match) continue;
		const handler = ((await load()) as Partial<Record<Method, Handler>>)[
			(init.method ?? 'GET') as Method
		];
		if (!handler) return new Response(null, { status: 405 });
		const event = {
			url,
			request: new Request(url, init),
			params: Object.fromEntries(names.map((name, i) => [name, match[i + 1]])),
			locals: { user: { id: 'user', role } },
			fetch: (path: string, inner?: RequestInit) => dispatch(INTERNAL_ROUTES, path, inner)
		};
		try {
			return await handler(event as never);
		} catch (thrown) {
			const { status, body } = thrown as { status?: number; body?: unknown };
			if (!status) throw thrown;
			return Response.json(body, { status });
		}
	}
	return Response.json({ message: 'Not Found' }, { status: 404 });
}

const send = (method: Method, path: string, body?: unknown) =>
	dispatch(COMPAT_ROUTES, path, {
		method,
		headers: { 'x-api-key': 'the-key' },
		...(body === undefined ? {} : { body: JSON.stringify(body) })
	});

// The structs of the client, as far as it reads answers into them.
type GoType = 'int' | 'float64' | 'string' | 'bool' | 'time' | 'object' | [GoType] | GoStruct;
interface GoStruct {
	[field: string]: GoType;
}
const STATISTICS: GoStruct = { episodeCount: 'int', episodeFileCount: 'int' };
const SEASON: GoStruct = { seasonNumber: 'int', monitored: 'bool', statistics: STATISTICS };
const SERIES: GoStruct = {
	id: 'int',
	title: 'string',
	tvdbId: 'int',
	tmdbId: 'int',
	titleSlug: 'string',
	qualityProfileId: 'int',
	rootFolderPath: 'string',
	seasonFolder: 'bool',
	monitored: 'bool',
	seriesType: 'string',
	tags: ['int'],
	seasons: [SEASON],
	monitorNewItems: 'string',
	language: { id: 'int' },
	addOptions: { monitor: 'string', searchForMissingEpisodes: 'bool' }
};
const SERIES_STATUS: GoStruct = {
	id: 'int',
	statistics: STATISTICS,
	seasons: [SEASON],
	addOptions: 'object'
};
const EPISODE: GoStruct = {
	id: 'int',
	seasonNumber: 'int',
	episodeNumber: 'int',
	monitored: 'bool',
	airDate: 'string',
	hasFile: 'bool',
	airDateUtc: 'time'
};
const MOVIE_RESOURCE: GoStruct = {
	id: 'int',
	title: 'string',
	tmdbId: 'int',
	year: 'int',
	titleSlug: 'string',
	qualityProfileId: 'int',
	rootFolderPath: 'string',
	monitored: 'bool',
	minimumAvailability: 'string',
	tags: ['int'],
	addOptions: { searchForMovie: 'bool', monitor: 'string' }
};
const MOVIE_STATUS: GoStruct = { id: 'int', hasFile: 'bool' };
const QUEUE: GoStruct = {
	id: 'int',
	movieId: 'int',
	seriesId: 'int',
	episodeId: 'int',
	seasonNumber: 'int',
	title: 'string',
	status: 'string',
	trackedDownloadStatus: 'string',
	trackedDownloadState: 'string',
	downloadId: 'string',
	outputPath: 'string',
	size: 'float64',
	sizeleft: 'float64',
	estimatedCompletionTime: 'time'
};

const RFC3339 = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]\d\d:\d\d)$/;

/** Fails where encoding/json would: any other type is an error, null and absent are not. */
function decode(type: GoType, value: unknown, path: string): void {
	if (value === null || value === undefined) return;
	if (Array.isArray(type)) {
		expect(Array.isArray(value), path).toBe(true);
		(value as unknown[]).forEach((entry, i) => decode(type[0], entry, `${path}[${i}]`));
	} else if (typeof type === 'object') {
		expect(typeof value === 'object' && !Array.isArray(value), path).toBe(true);
		for (const [field, fieldType] of Object.entries(type)) {
			// Go matches the names of fields without regard to case.
			for (const [key, entry] of Object.entries(value as object)) {
				if (key.toLowerCase() === field.toLowerCase()) decode(fieldType, entry, `${path}.${key}`);
			}
		}
	} else if (type === 'int') expect(Number.isInteger(value), `${path}: ${value}`).toBe(true);
	else if (type === 'time') expect(value, path).toMatch(RFC3339);
	else
		expect(typeof value, path).toBe({ float64: 'number', bool: 'boolean' }[type as string] ?? type);
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- JSON of the API under test
async function read(type: GoType, method: Method, path: string, body?: unknown): Promise<any> {
	const response = await send(method, path, body);
	expect(response.ok, `${method} ${path}: ${response.status}`).toBe(true);
	const json = await response.json();
	decode(type, json, path);
	return json;
}

/** Only the fields of the struct, as the client sends a looked-up resource back. */
function encode(type: GoStruct, value: Record<string, unknown>): Record<string, unknown> {
	return Object.fromEntries(
		Object.keys(type)
			.filter((field) => value[field] !== undefined && value[field] !== null)
			.map((field) => [field, value[field]])
	);
}

interface Season {
	seasonNumber: number;
	monitored: boolean;
	statistics?: { episodeCount: number; episodeFileCount: number };
}
interface Episode {
	id: number;
	seasonNumber: number;
	monitored: boolean;
	airDate: string | null;
	hasFile: boolean;
}
interface QueueItem {
	episodeId: number;
	seasonNumber?: number;
	status: string;
	trackedDownloadState: string;
	downloadId: string;
	size: number;
	sizeleft: number;
}
/** A requested season as the client numbers it; without a date it goes by number. */
interface Requested {
	number: number;
	firstAirDate?: string;
	episodeCount?: number;
}
interface Selection {
	whole: number[];
	partial: Set<number>;
}

const isComplete = (stats?: { episodeCount: number; episodeFileCount: number }) =>
	!!stats && stats.episodeCount > 0 && stats.episodeFileCount >= stats.episodeCount;

async function submitMovie(): Promise<number> {
	const [profile] = await read([{ id: 'int', name: 'string' }], 'GET', `${R}/qualityprofile`);
	const matches = await read([MOVIE_RESOURCE], 'GET', `${R}/movie?tmdbId=${MOVIE}`);
	const existing = matches.find((movie: { tmdbId: number }) => movie.tmdbId === MOVIE);
	if (existing) return existing.id;
	const found = await read(MOVIE_RESOURCE, 'GET', `${R}/movie/lookup/tmdb?tmdbId=${MOVIE}`);
	const created = await read(MOVIE_RESOURCE, 'POST', `${R}/movie`, {
		...encode(MOVIE_RESOURCE, found),
		id: undefined,
		rootFolderPath: '/movies',
		qualityProfileId: profile.id,
		monitored: true,
		minimumAvailability: 'released',
		addOptions: { searchForMovie: true, monitor: 'movieOnly' }
	});
	return created.id;
}

const episodesOf = (id: number, season: number): Promise<Episode[]> =>
	read([EPISODE], 'GET', `${S}/episode?seriesId=${id}&seasonNumber=${season}`);

async function regularEpisodes(id: number, list: Season[]): Promise<Episode[]> {
	const regular = list.filter((season) => season.seasonNumber > 0);
	return (await Promise.all(regular.map((season) => episodesOf(id, season.seasonNumber)))).flat();
}

/** matchSeasons: a season that is covered in full by number, any other by episode. */
function matchSeasons(list: Episode[], requested: Requested[]): Selection {
	const aired = list
		.filter((episode) => episode.airDate)
		.sort((a, b) => a.airDate!.localeCompare(b.airDate!));
	const selection: Selection = { whole: [], partial: new Set() };
	for (const { number, firstAirDate, episodeCount = 0 } of requested) {
		const start = aired.findIndex((episode) => episode.airDate === firstAirDate);
		if (start < 0) {
			selection.whole.push(number);
			continue;
		}
		const matched = aired.slice(start, start + episodeCount);
		for (const season of new Set(matched.map((episode) => episode.seasonNumber))) {
			const ids = matched.filter((e) => e.seasonNumber === season).map((e) => e.id);
			const total = list.filter((episode) => episode.seasonNumber === season).length;
			if (ids.length === total) selection.whole.push(season);
			else ids.forEach((id) => selection.partial.add(id));
		}
	}
	return selection;
}

async function submitSeries(requested: Requested[]): Promise<number> {
	const [profile] = await read([{ id: 'int', name: 'string' }], 'GET', `${S}/qualityprofile`);
	const dated = requested.some((season) => season.firstAirDate);
	const find = async () =>
		(await read([SERIES], 'GET', `${S}/series?tvdbId=${TVDB}`)).find(
			(show: { tvdbId: number }) => show.tvdbId === TVDB
		);
	let show = await find();
	if (!show) {
		const lookup = await read([SERIES], 'GET', `${S}/series/lookup?term=tvdb%3A${TVDB}`);
		const found = lookup.find((entry: { tvdbId: number }) => entry.tvdbId === TVDB);
		// Sonarr v4 has no metadata languages and does not know this route.
		expect((await send('GET', '/api/sonarr/api/v5/settings/metadata')).status).toBe(404);
		show = await read(SERIES, 'POST', `${S}/series`, {
			...encode(SERIES, found),
			id: undefined,
			rootFolderPath: '/tv',
			qualityProfileId: profile.id,
			seasonFolder: true,
			monitored: true,
			seriesType: 'standard',
			monitorNewItems: 'none',
			seasons: found.seasons.map(({ seasonNumber }: Season) => ({
				seasonNumber,
				monitored: !dated && requested.some((season) => season.number === seasonNumber)
			})),
			addOptions: { searchForMissingEpisodes: !dated }
		});
		if (!dated) return show.id;
	}
	await addSeasons(show.id, requested, dated);
	return show.id;
}

/** adoptSeries and addSeasons. */
async function addSeasons(id: number, requested: Requested[], dated: boolean): Promise<void> {
	let selection: Selection = { whole: requested.map((r) => r.number), partial: new Set() };
	let snapshot: Episode[] = [];
	if (dated) {
		const added = await read(SERIES_STATUS, 'GET', `${S}/series/${id}`);
		expect(added.addOptions ?? null).toBeNull();
		snapshot = await regularEpisodes(id, added.seasons);
		selection = matchSeasons(snapshot, requested);
	}

	const raw = await read(SERIES, 'GET', `${S}/series/${id}`);
	const wanted = (raw.seasons as Season[]).filter((s) => selection.whole.includes(s.seasonNumber));
	const toSearch = wanted.filter((s) => !s.monitored || !isComplete(s.statistics));
	if (!raw.monitored || wanted.some((season) => !season.monitored)) {
		for (const season of wanted) season.monitored = true;
		expect((await send('PUT', `${S}/series/${id}`, { ...raw, monitored: true })).ok).toBe(true);
	}

	const partial = snapshot.filter((episode) => selection.partial.has(episode.id));
	const ofWhole = (await Promise.all(selection.whole.map((n) => episodesOf(id, n)))).flat();
	const episodeIds = [...partial, ...ofWhole].filter((e) => !e.monitored).map((e) => e.id);
	if (episodeIds.length > 0) {
		const body = { episodeIds, monitored: true };
		expect((await send('PUT', `${S}/episode/monitor`, body)).ok).toBe(true);
	}

	const command = async (body: object) =>
		expect((await send('POST', `${S}/command`, body)).ok).toBe(true);
	for (const { seasonNumber } of toSearch) {
		await command({ name: 'SeasonSearch', seriesId: id, seasonNumber });
	}
	const searchIds = partial.filter((episode) => !episode.hasFile).map((episode) => episode.id);
	if (searchIds.length > 0) await command({ name: 'EpisodeSearch', episodeIds: searchIds });
}

/** statusFromQueue: EvaluateQueue and the bytes of EvaluateProgress. */
async function statusFromQueue(base: string, queue: QueueItem[]) {
	if (queue.some((item) => item.status === 'failed' || item.trackedDownloadState === 'failed')) {
		const config = await read(
			{ autoRedownloadFailed: 'bool' },
			'GET',
			`${base}/config/downloadclient`
		);
		return { status: config.autoRedownloadFailed === false ? 'failed' : 'queued' };
	}
	const downloads = [...new Map(queue.map((item) => [item.downloadId, item])).values()];
	const running = ['downloading', 'importing', 'importPending', 'importBlocked'];
	return {
		status: queue.some((item) => running.includes(item.trackedDownloadState))
			? 'downloading'
			: 'queued',
		total: downloads.reduce((sum, item) => sum + item.size, 0),
		left: downloads.reduce((sum, item) => sum + item.sizeleft, 0)
	};
}

async function checkMovie(id: number) {
	const queue = await read([QUEUE], 'GET', `${R}/queue/details?movieId=${id}`);
	if (queue.length === 0) {
		if ((await send('GET', `${R}/movie/${id}`)).status === 404) return { status: 'removed' };
		const movie = await read(MOVIE_STATUS, 'GET', `${R}/movie/${id}`);
		if (movie.hasFile) return { status: 'completed' };
	}
	return statusFromQueue(R, queue);
}

async function checkSeries(id: number, requested: Requested[]) {
	const show = await read(SERIES_STATUS, 'GET', `${S}/series/${id}`);
	let selection: Selection = { whole: requested.map((r) => r.number), partial: new Set() };
	let list: Episode[] = [];
	if (requested.some((season) => season.firstAirDate)) {
		list = await regularEpisodes(id, show.seasons);
		selection = matchSeasons(list, requested);
	}
	const all: QueueItem[] = await read([QUEUE], 'GET', `${S}/queue/details?seriesId=${id}`);
	const queue = all.filter(
		(item) =>
			selection.partial.has(item.episodeId) || selection.whole.includes(item.seasonNumber ?? -1)
	);
	if (queue.length === 0) {
		const stats = { episodeCount: 0, episodeFileCount: 0 };
		for (const season of show.seasons as Season[]) {
			if (!selection.whole.includes(season.seasonNumber)) continue;
			stats.episodeCount += season.statistics!.episodeCount;
			stats.episodeFileCount += season.statistics!.episodeFileCount;
		}
		const today = new Date().toISOString();
		for (const episode of list.filter((e) => selection.partial.has(e.id))) {
			if (!episode.hasFile && episode.airDate! > today) continue;
			stats.episodeCount++;
			if (episode.hasFile) stats.episodeFileCount++;
		}
		if (isComplete(stats)) return { status: 'completed' };
	}
	return statusFromQueue(S, queue);
}

const GB = 1_000_000_000;
function addQueued(values: Partial<typeof downloadQueue.$inferInsert>) {
	testDb.db
		.insert(downloadQueue)
		.values({
			downloadClientId: 'client',
			downloadId: 'job',
			title: 'Release',
			protocol: 'usenet',
			size: 4 * GB,
			...values
		})
		.run();
}
const updateQueue = (values: Partial<typeof downloadQueue.$inferInsert>) =>
	testDb.db.update(downloadQueue).set(values).run();

const episodeRows = (season: number) =>
	testDb.db.select().from(episodes).where(eq(episodes.seasonNumber, season)).all();
const idsOf = (season: number) => episodeRows(season).map((episode) => episode.id);
const monitoredSeasons = () =>
	testDb.db
		.select()
		.from(seasons)
		.where(eq(seasons.monitored, true))
		.all()
		.map((season) => season.seasonNumber)
		.sort();
/** The episodes a SeasonSearch went after, by season. */
const seasonSearches = () =>
	searchForMissingEpisodes.mock.calls.map(([, , options]) => [...options.episodeIds].sort());

beforeEach(() => {
	for (const table of [
		downloadQueue,
		episodes,
		seasons,
		series,
		movies,
		libraries,
		rootFolders,
		downloadClients,
		arrIdMappings
	]) {
		testDb.db.delete(table).run();
	}
	vi.clearAllMocks();
	searchForMissingEpisodes.mockResolvedValue({ results: [], summary: {} });
	searchForEpisode.mockResolvedValue({ success: false });
	triggerMovieSearch.mockResolvedValue({ triggered: true });
	triggerSeriesSearch.mockResolvedValue({ triggered: true });
	role = 'admin';

	const { db } = testDb;
	db.insert(scoringProfiles)
		.values({ id: 'balanced', name: 'Balanced' })
		.onConflictDoNothing()
		.run();
	db.insert(settings)
		.values({ key: 'arr_compat_enabled', value: 'true' })
		.onConflictDoUpdate({ target: settings.key, set: { value: 'true' } })
		.run();
	db.insert(rootFolders)
		.values([
			{ id: 'rf-tv', name: 'TV', path: '/tv', mediaType: 'tv' },
			{ id: 'rf-movies', name: 'Movies', path: '/movies', mediaType: 'movie' }
		])
		.run();
	db.insert(libraries).values({ id: 'lib', name: 'All', slug: 'all', mediaType: 'tv' }).run();
	db.insert(downloadClients)
		.values({ id: 'client', name: 'sab', implementation: 'sabnzbd', host: 'x', port: 1 })
		.run();
});

describe('the options of a connection', () => {
	it.each([
		[S, 'Sonarr'],
		[R, 'Radarr']
	])('are read from %s', async (base, appName) => {
		const status = await read(
			{ appName: 'string', version: 'string' },
			'GET',
			`${base}/system/status`
		);
		expect(status.appName).toBe(appName);
		const folder: GoStruct = {
			path: 'string',
			freeSpace: 'int',
			totalSpace: 'int',
			accessible: 'bool'
		};
		expect(await read([folder], 'GET', `${base}/rootfolder`)).toHaveLength(1);
		await read([{ id: 'int', label: 'string' }], 'GET', `${base}/tag`);
		const config = await read(
			{ autoRedownloadFailed: 'bool' },
			'GET',
			`${base}/config/downloadclient`
		);
		expect(config.autoRedownloadFailed).toBe(true);
	});

	it.each([S, R])('%s/config/downloadclient is for admins, with the layer on', async (base) => {
		role = 'user';
		expect((await send('GET', `${base}/config/downloadclient`)).status).toBe(403);
		role = 'admin';
		testDb.db.update(settings).set({ value: 'false' }).run();
		expect((await send('GET', `${base}/config/downloadclient`)).ok).toBe(false);
	});
});

describe('a new movie', () => {
	it('is added, searched and followed until it is on disk', async () => {
		// Another movie in the library is not taken for it.
		testDb.db.insert(movies).values({ id: 'other', tmdbId: 1, title: 'Other', path: 'O' }).run();
		const id = await submitMovie();
		expect(triggerMovieSearch).toHaveBeenCalledTimes(1);
		const [movie] = testDb.db.select().from(movies).where(eq(movies.tmdbId, MOVIE)).all();
		expect(movie).toMatchObject({ monitored: true, rootFolderId: 'rf-movies' });
		// A request that is repeated finds it.
		expect(await submitMovie()).toBe(id);
		expect(triggerMovieSearch).toHaveBeenCalledTimes(1);

		expect(await checkMovie(id)).toMatchObject({ status: 'queued' });
		addQueued({ movieId: movie.id, status: 'downloading', progress: '0.25', eta: 60 });
		expect(await checkMovie(id)).toEqual({ status: 'downloading', total: 4 * GB, left: 3 * GB });
		updateQueue({ status: 'importing', progress: '1' });
		expect(await checkMovie(id)).toMatchObject({ status: 'downloading', left: 0 });
		// A torrent that seeds on after the import does not hold it up.
		updateQueue({ status: 'seeding-imported', protocol: 'torrent' });
		testDb.db.update(movies).set({ hasFile: true }).where(eq(movies.id, movie.id)).run();
		expect(await checkMovie(id)).toEqual({ status: 'completed' });
	});

	it('stays queued while a failed download is searched again, and is gone once deleted', async () => {
		const id = await submitMovie();
		const [movie] = testDb.db.select().from(movies).all();
		addQueued({ movieId: movie.id, status: 'failed', isAutomatic: true });
		expect(await checkMovie(id)).toMatchObject({ status: 'queued' });
		testDb.db.delete(downloadQueue).run();
		testDb.db.delete(movies).run();
		expect(await checkMovie(id)).toEqual({ status: 'removed' });
	});
});

describe('a new series with one season selected', () => {
	it('by number: only that season is monitored and searched', async () => {
		await submitSeries([{ number: 2 }]);
		expect(monitoredSeasons()).toEqual([2]);
		expect(triggerSeriesSearch).toHaveBeenCalledTimes(1);
		const monitored = testDb.db.select().from(episodes).where(eq(episodes.monitored, true)).all();
		expect(monitored.map((episode) => episode.id).sort()).toEqual(idsOf(2).sort());
	});

	it('by air date: added with nothing monitored, then the matched season', async () => {
		const requested = [{ number: 2, firstAirDate: '2021-01-01', episodeCount: 3 }];
		const id = await submitSeries(requested);
		expect(triggerSeriesSearch).not.toHaveBeenCalled();
		expect(monitoredSeasons()).toEqual([2]);
		await vi.waitFor(() => expect(seasonSearches()).toEqual([idsOf(2).sort()]));

		// A pack of the whole series counts for this season, once.
		const [show] = testDb.db.select().from(series).all();
		expect(await checkSeries(id, requested)).toMatchObject({ status: 'queued' });
		addQueued({
			seriesId: show.id,
			episodeIds: [...idsOf(1), ...idsOf(2)],
			status: 'downloading',
			progress: '0.5'
		});
		expect(await checkSeries(id, requested)).toEqual({
			status: 'downloading',
			total: 4 * GB,
			left: 2 * GB
		});
		expect(await checkSeries(id, [{ number: 3 }])).toMatchObject({ status: 'queued', total: 0 });

		testDb.db.delete(downloadQueue).run();
		const [first] = idsOf(2);
		testDb.db.update(episodes).set({ hasFile: true }).where(eq(episodes.id, first)).run();
		expect(await checkSeries(id, requested)).toMatchObject({ status: 'queued' });
		testDb.db.update(episodes).set({ hasFile: true }).where(eq(episodes.seasonNumber, 2)).run();
		expect(await checkSeries(id, requested)).toEqual({ status: 'completed' });
	});
});

describe('another season of a series in the library', () => {
	let id: number;
	beforeEach(async () => {
		id = await submitSeries([{ number: 1 }]);
		testDb.db.update(episodes).set({ hasFile: true }).where(eq(episodes.seasonNumber, 1)).run();
		triggerSeriesSearch.mockClear();
	});

	it('is monitored and searched, the others are left alone', async () => {
		expect(await submitSeries([{ number: 2 }])).toBe(id);
		expect(monitoredSeasons()).toEqual([1, 2]);
		await vi.waitFor(() => expect(seasonSearches()).toEqual([idsOf(2).sort()]));
		// A season that is on disk is not searched again.
		await submitSeries([{ number: 1 }]);
		expect(searchForMissingEpisodes).toHaveBeenCalledTimes(1);
		expect(await checkSeries(id, [{ number: 1 }])).toEqual({ status: 'completed' });
		expect(await checkSeries(id, [{ number: 2 }])).toMatchObject({ status: 'queued' });
	});

	it('is searched when it is the specials, but only those that aired', async () => {
		await submitSeries([{ number: 0 }]);
		expect(monitoredSeasons()).toEqual([0, 1]);
		const [aired] = idsOf(0);
		await vi.waitFor(() =>
			expect(searchForEpisode.mock.calls).toEqual([[{ episodeId: aired, withoutPacks: true }]])
		);
		expect(searchForMissingEpisodes).not.toHaveBeenCalled();
	});

	it('is complete with what has aired while it is on air', async () => {
		await submitSeries([{ number: 3 }]);
		const [first, second] = idsOf(3);
		testDb.db.update(episodes).set({ hasFile: true }).where(eq(episodes.id, first)).run();
		expect(await checkSeries(id, [{ number: 3 }])).toMatchObject({ status: 'queued' });
		testDb.db.update(episodes).set({ hasFile: true }).where(eq(episodes.id, second)).run();
		expect(await checkSeries(id, [{ number: 3 }])).toEqual({ status: 'completed' });
	});

	it('is taken episode by episode when one of them has no air date yet', async () => {
		const requested = [{ number: 3, firstAirDate: '2022-01-01', episodeCount: 4 }];
		await submitSeries(requested);
		const dated = idsOf(3).slice(0, 3);
		await vi.waitFor(() =>
			expect(searchForEpisode.mock.calls.map(([params]) => params.episodeId)).toEqual(dated)
		);
		expect(episodeRows(3).map((episode) => episode.monitored)).toEqual([true, true, true, false]);
		// Without the season the later searches would pass these episodes over.
		expect(monitoredSeasons()).toEqual([1, 3]);

		// A pack is followed whichever of its episodes comes first.
		const [show] = testDb.db.select().from(series).all();
		addQueued({ seriesId: show.id, seasonNumber: 3, episodeIds: idsOf(3).reverse() });
		expect(await checkSeries(id, requested)).toMatchObject({ status: 'downloading' });
	});
});
