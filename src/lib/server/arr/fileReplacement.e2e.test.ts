/**
 * Replays, against the route handlers and a real database, what a client that
 * found a broken library file does to have it replaced: find the import, mark
 * the release as failed, wait for the search, and if that brings nothing
 * delete the file and search again.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { createTestDb, type TestDatabase } from '../../../test/db-helper.js';
import {
	arrIdMappings,
	blocklist,
	downloadClients,
	downloadHistory,
	downloadQueue,
	episodeFiles,
	episodes,
	movieFiles,
	movies,
	rootFolders,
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

const searchForMovie = vi.fn();
const searchForEpisode = vi.fn();
vi.mock('#lib/server/library/searchOnAdd/index.js', () => ({
	searchOnAdd: { searchForMovie, searchForEpisode }
}));

vi.mock('node:fs/promises', async (importOriginal) => ({
	...(await importOriginal<typeof import('node:fs/promises')>()),
	rmdir: vi.fn().mockResolvedValue(undefined)
}));
const deletePhysicalFile = vi.fn().mockResolvedValue(undefined);
const isRootFolderAvailable = vi.fn().mockResolvedValue(true);
vi.mock('#lib/server/downloadClients/import/FileTransfer.js', async (importOriginal) => ({
	...(await importOriginal<typeof import('#lib/server/downloadClients/import/FileTransfer.js')>()),
	deletePhysicalFile: (...args: unknown[]) => deletePhysicalFile(...args),
	isRootFolderAvailable: (path: string) => isRootFolderAvailable(path)
}));
const { getFileManagementSettings, invalidateFileManagementCache, setFileManagementSettings } =
	await import('#lib/server/settings/file-management.js');
const { setAutoSearchGloballyPaused } =
	await import('#lib/server/monitoring/global-search-pause.js');

type Handler = (event: never) => Response | Promise<Response>;
type Route = Partial<Record<'GET' | 'POST' | 'DELETE', Handler>>;

const S = '/api/sonarr/api/v3';
const R = '/api/radarr/api/v3';
const API = '../../../routes/api';
const COMPAT_ROUTES: [string, () => Promise<unknown>][] = [
	[`${S}/history/failed/:id`, () => import(`${API}/sonarr/api/v3/history/failed/[id]/+server.js`)],
	[`${S}/history`, () => import(`${API}/sonarr/api/v3/history/+server.js`)],
	[`${S}/episode/:id`, () => import(`${API}/sonarr/api/v3/episode/[id]/+server.js`)],
	[`${S}/episode`, () => import(`${API}/sonarr/api/v3/episode/+server.js`)],
	[`${S}/episodefile/bulk`, () => import(`${API}/sonarr/api/v3/episodefile/bulk/+server.js`)],
	[`${S}/episodefile/:id`, () => import(`${API}/sonarr/api/v3/episodefile/[id]/+server.js`)],
	[`${S}/episodefile`, () => import(`${API}/sonarr/api/v3/episodefile/+server.js`)],
	[`${S}/queue/details`, () => import(`${API}/sonarr/api/v3/queue/details/+server.js`)],
	[`${S}/queue/:id`, () => import(`${API}/sonarr/api/v3/queue/[id]/+server.js`)],
	[`${S}/queue`, () => import(`${API}/sonarr/api/v3/queue/+server.js`)],
	[`${S}/downloadclient/test`, () => import(`${API}/sonarr/api/v3/downloadclient/test/+server.js`)],
	[`${S}/downloadclient/:id`, () => import(`${API}/sonarr/api/v3/downloadclient/[id]/+server.js`)],
	[`${S}/command`, () => import(`${API}/sonarr/api/v3/command/+server.js`)],
	[`${S}/series`, () => import(`${API}/sonarr/api/v3/series/+server.js`)],
	[`${R}/history/failed/:id`, () => import(`${API}/radarr/api/v3/history/failed/[id]/+server.js`)],
	[`${R}/history`, () => import(`${API}/radarr/api/v3/history/+server.js`)],
	[`${R}/movie/:id`, () => import(`${API}/radarr/api/v3/movie/[id]/+server.js`)],
	[`${R}/movie`, () => import(`${API}/radarr/api/v3/movie/+server.js`)],
	[`${R}/moviefile/bulk`, () => import(`${API}/radarr/api/v3/moviefile/bulk/+server.js`)],
	[`${R}/moviefile/:id`, () => import(`${API}/radarr/api/v3/moviefile/[id]/+server.js`)],
	[`${R}/moviefile`, () => import(`${API}/radarr/api/v3/moviefile/+server.js`)],
	[`${R}/queue/details`, () => import(`${API}/radarr/api/v3/queue/details/+server.js`)],
	[`${R}/queue/:id`, () => import(`${API}/radarr/api/v3/queue/[id]/+server.js`)],
	[`${R}/queue`, () => import(`${API}/radarr/api/v3/queue/+server.js`)],
	[`${R}/downloadclient/test`, () => import(`${API}/radarr/api/v3/downloadclient/test/+server.js`)],
	[`${R}/downloadclient/:id`, () => import(`${API}/radarr/api/v3/downloadclient/[id]/+server.js`)],
	[`${R}/command`, () => import(`${API}/radarr/api/v3/command/+server.js`)]
];
/** Cinephage's own routes, which the compat routes call through event.fetch. */
const INTERNAL_ROUTES: [string, () => Promise<unknown>][] = [
	[
		'/api/queue/history/:id/blocklist',
		() => import(`${API}/queue/history/[id]/blocklist/+server.js`)
	],
	['/api/queue/:id', () => import(`${API}/queue/[id]/+server.js`)],
	[
		'/api/library/movies/:id/files/:fileId',
		() => import(`${API}/library/movies/[id]/files/[fileId]/+server.js`)
	],
	[
		'/api/library/episodes/:id/files/:fileId',
		() => import(`${API}/library/episodes/[id]/files/[fileId]/+server.js`)
	]
];

let role = 'admin';
/** Keys the internal requests were sent with. */
let forwardedKeys: (string | null)[] = [];

/** One request, matched and answered as SvelteKit would. */
async function dispatch(
	routes: [string, () => Promise<unknown>][],
	target: string,
	init: RequestInit = {}
): Promise<Response> {
	const url = new URL(target, 'http://localhost');
	for (const [pattern, load] of routes) {
		const names = [...pattern.matchAll(/:(\w+)/g)].map((match) => match[1]);
		const match = new RegExp(`^${pattern.replace(/:\w+/g, '([^/]+)')}$`).exec(url.pathname);
		if (!match) continue;
		const method = (init.method ?? 'GET') as keyof Route;
		const handler = ((await load()) as Route)[method];
		if (!handler) return new Response(null, { status: 405 });
		const event = {
			url,
			request: new Request(url, init),
			params: Object.fromEntries(names.map((name, i) => [name, match[i + 1]])),
			locals: { user: { role } },
			fetch: (path: string, inner?: RequestInit) => {
				forwardedKeys.push(new Headers(inner?.headers).get('x-api-key'));
				return dispatch(INTERNAL_ROUTES, path, inner);
			}
		};
		try {
			return await handler(event as never);
		} catch (thrown) {
			const { status, body } = thrown as { status?: number; body?: unknown };
			if (!status) throw thrown;
			return Response.json(body, { status });
		}
	}
	throw new Error(`No route for ${url.pathname}`);
}

const send = (method: string, path: string, body?: unknown) =>
	dispatch(COMPAT_ROUTES, path, {
		method,
		headers: { 'x-api-key': 'the-key' },
		...(body === undefined ? {} : { body: JSON.stringify(body) })
	});

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- JSON of the API under test
async function get(path: string): Promise<any> {
	const response = await send('GET', path);
	expect(response.status, path).toBe(200);
	return response.json();
}

const ROOT = '/library-test';
const SHOW = join(ROOT, 'tv', 'Show');
const PACK = 'SABnzbd_nzo_pack';
const MOVIE_JOB = 'SABnzbd_nzo_movie';
const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString();

function addHistory(values: Partial<typeof downloadHistory.$inferInsert>) {
	testDb.db
		.insert(downloadHistory)
		.values({ title: 'Release', status: 'imported', protocol: 'usenet', ...values })
		.run();
}

function addQueued(values: Partial<typeof downloadQueue.$inferInsert>) {
	testDb.db
		.insert(downloadQueue)
		.values({
			downloadClientId: 'client',
			downloadId: 'new-job',
			title: 'New',
			protocol: 'usenet',
			...values
		})
		.run();
}

/** A download that was grabbed and failed, as the monitor records it. */
function addFailed(downloadId: string, values: Partial<typeof downloadHistory.$inferInsert>) {
	addHistory({
		downloadId,
		status: 'failed',
		statusReason: 'Aborted',
		grabbedAt: at(20),
		createdAt: at(25),
		...values
	});
}

/** A search that runs until the test ends it. */
function pendingSearch(search: typeof searchForMovie): () => void {
	let finish = () => {};
	search.mockImplementationOnce(
		() => new Promise<void>((resolve) => void (finish = () => resolve()))
	);
	return () => finish();
}

beforeEach(() => {
	for (const table of [
		downloadHistory,
		downloadQueue,
		blocklist,
		episodeFiles,
		episodes,
		seasons,
		series,
		movieFiles,
		movies,
		rootFolders,
		downloadClients,
		arrIdMappings
	]) {
		testDb.db.delete(table).run();
	}
	vi.clearAllMocks();
	searchForMovie.mockReset().mockResolvedValue({ success: false });
	searchForEpisode.mockReset().mockResolvedValue({ success: false });
	role = 'admin';
	forwardedKeys = [];
	setCompat('true');

	const { db } = testDb;
	db.insert(rootFolders)
		.values([
			{ id: 'rf-tv', name: 'TV', path: `${ROOT}/tv`, mediaType: 'tv' },
			{ id: 'rf-movies', name: 'Movies', path: `${ROOT}/movies`, mediaType: 'movie' }
		])
		.run();
	db.insert(downloadClients)
		.values({ id: 'client', name: 'sab', implementation: 'sabnzbd', host: 'x', port: 1 })
		.run();
	db.insert(series)
		.values({ id: 'show', tmdbId: 1, title: 'Show', path: 'Show', rootFolderId: 'rf-tv' })
		.run();
	db.insert(seasons).values({ id: 'season', seriesId: 'show', seasonNumber: 1 }).run();
	db.insert(episodes)
		.values(
			[1, 2, 3].map((episodeNumber) => ({
				id: `e${episodeNumber}`,
				seriesId: 'show',
				seasonId: 'season',
				seasonNumber: 1,
				episodeNumber,
				hasFile: true
			}))
		)
		.run();
	// Episodes 1 and 2 share a file.
	db.insert(episodeFiles)
		.values(
			[
				{ id: 'f12', relativePath: 'S01/E01-E02.mkv', episodeIds: ['e1', 'e2'], dateAdded: at(10) },
				{ id: 'f3', relativePath: 'S01/E03.mkv', episodeIds: ['e3'], dateAdded: at(10) }
			].map((file) => ({ ...file, seriesId: 'show', seasonNumber: 1 }))
		)
		.run();
	db.insert(movies)
		.values({
			id: 'movie',
			tmdbId: 2,
			title: 'Movie',
			path: 'Movie (2020)',
			rootFolderId: 'rf-movies',
			hasFile: true
		})
		.run();
	db.insert(movieFiles)
		.values({ id: 'mf', movieId: 'movie', relativePath: 'Movie.mkv', dateAdded: at(10) })
		.run();
});

function setCompat(value: string) {
	testDb.db
		.insert(settings)
		.values({ key: 'arr_compat_enabled', value })
		.onConflictDoUpdate({ target: settings.key, set: { value } })
		.run();
}

function addPackImport() {
	addHistory({
		downloadId: PACK,
		title: 'Show.S01',
		seriesId: 'show',
		episodeIds: ['e1', 'e2', 'e3'],
		grabbedAt: at(0),
		importedAt: at(10),
		importedPath: SHOW,
		episodeFileIds: ['f12', 'f3'],
		importedFiles: [
			{
				sourcePath: '/downloads/tv/Show.S01/one.mkv',
				destPath: join(SHOW, 'S01/E01-E02.mkv'),
				fileId: 'f12',
				episodeIds: ['e1', 'e2']
			},
			{
				sourcePath: '/downloads/tv/Show.S01/three.mkv',
				destPath: join(SHOW, 'S01/E03.mkv'),
				fileId: 'f3',
				episodeIds: ['e3']
			}
		]
	});
}

function addMovieImport() {
	addHistory({
		downloadId: MOVIE_JOB,
		title: 'Movie.2020',
		movieId: 'movie',
		grabbedAt: at(0),
		importedAt: at(10),
		importedPath: join(ROOT, 'movies/Movie (2020)/Movie.mkv'),
		movieFileId: 'mf',
		importedFiles: [
			{
				sourcePath: '/downloads/movies/Movie.2020/m.mkv',
				destPath: join(ROOT, 'movies/Movie (2020)/Movie.mkv'),
				fileId: 'mf'
			}
		]
	});
}

describe('replacing a broken file of a season pack through the Sonarr API', () => {
	it('goes from the import to a new search, step by step', async () => {
		addPackImport();

		// 1. The import of the broken file, found by its path in the download folder.
		const imported = await get(`${S}/history?downloadId=${PACK}&eventType=3&pageSize=1000`);
		expect(imported.records).toHaveLength(3);
		const own = imported.records.filter((r: { data: { droppedPath: string } }) =>
			r.data.droppedPath.endsWith('tv/Show.S01/one.mkv')
		);
		expect(own).toHaveLength(2);
		const ids: number[] = own.map((r: { episodeId: number }) => r.episodeId);
		expect(new Set(ids).size).toBe(2);
		const fileId = Number(own[0].data.fileId);

		// 2. The file the first episode holds now, from either end.
		const episode = await get(`${S}/episode/${ids[0]}`);
		expect(episode).toMatchObject({ episodeFileId: fileId, seasonNumber: 1 });
		const file = await get(`${S}/episodefile/${fileId}`);
		expect(file).toMatchObject({ id: fileId, path: own[0].data.importedPath, dateAdded: at(10) });
		const covered = await get(`${S}/episode?episodeFileId=${fileId}`);
		expect(covered.map((e: { id: number }) => e.id).sort()).toEqual([...ids].sort());
		expect(covered[0].seriesId).toBe(episode.seriesId);

		// 3. Nothing is on its way yet.
		const details = `${S}/queue/details?${ids.map((id) => `episodeIds=${id}`).join('&')}`;
		expect(await get(details)).toEqual([]);

		// 4. The grab to fail, and the newest grab of each episode.
		const grabs = await get(`${S}/history?downloadId=${PACK}&eventType=1&pageSize=1`);
		expect(grabs.records).toHaveLength(1);
		const newest = async (id: number) =>
			(await get(`${S}/history?eventType=1&pageSize=1&episodeId=${id}`)).records[0];
		const since = Math.max(...(await Promise.all(ids.map(newest))).map((grab) => grab.id));

		// 5. Failing it blocklists the release and searches its episodes again.
		const finishSearch = pendingSearch(searchForEpisode);
		expect((await send('POST', `${S}/history/failed/${grabs.records[0].id}`, {})).status).toBe(200);
		expect(testDb.db.select().from(blocklist).all()).toMatchObject([{ title: 'Show.S01' }]);
		expect(forwardedKeys).toEqual(['the-key']);

		// 6. The search is seen while it runs.
		const searches = async () =>
			(await get(`${S}/command`)).filter(
				(c: { name: string; status: string; body: { episodeIds?: number[] } }) =>
					c.name === 'EpisodeSearch' &&
					['queued', 'started'].includes(c.status) &&
					c.body.episodeIds?.some((id) => ids.includes(id))
			);
		expect(await searches()).toHaveLength(1);
		finishSearch();
		await vi.waitFor(async () => expect(await searches()).toHaveLength(0));
		expect(searchForEpisode.mock.calls.map(([params]) => params.episodeId).sort()).toEqual([
			'e1',
			'e2',
			'e3'
		]);

		// It grabbed another pack: every episode of it finds it in the queue.
		addQueued({ id: 'q', seriesId: 'show', episodeIds: ['e3', 'e2', 'e1'], isAutomatic: true });
		expect(await get(details)).toMatchObject(
			[...ids].reverse().map((episodeId) => ({ downloadId: 'new-job', episodeId }))
		);

		// 7. That one fails too: it is off the queue, its failure follows its grab.
		testDb.db.update(downloadQueue).set({ status: 'failed' }).run();
		addFailed('new-job', { seriesId: 'show', episodeIds: ['e1', 'e2', 'e3'] });
		expect(await get(details)).toEqual([]);
		const grab = await newest(ids[0]);
		expect(grab.downloadId).toBe('new-job');
		expect(grab.id).toBeGreaterThan(since);
		const failures = await get(`${S}/history?downloadId=new-job&eventType=4&pageSize=1`);
		expect(failures.records[0].id).toBeGreaterThan(grab.id);

		// 8. The file is deleted and its episodes searched by the client.
		expect((await send('DELETE', `${S}/episodefile/${fileId}`)).status).toBe(200);
		expect(deletePhysicalFile).toHaveBeenCalledWith(
			join(SHOW, 'S01/E01-E02.mkv'),
			false,
			`${ROOT}/tv`
		);
		expect((await send('GET', `${S}/episodefile/${fileId}`)).status).toBe(404);
		expect((await get(`${S}/episode/${ids[0]}`)).episodeFileId).toBe(0);
		searchForEpisode.mockClear();
		expect(
			(await send('POST', `${S}/command`, { name: 'EpisodeSearch', episodeIds: ids })).status
		).toBe(200);
		await vi.waitFor(() => expect(searchForEpisode).toHaveBeenCalledTimes(2));

		// The import still names the file that is gone, by the same id.
		const after = await get(`${S}/history?downloadId=${PACK}&eventType=3&pageSize=1000`);
		expect(after.records).toEqual(imported.records);
	});

	it('lists the whole library by series and deletes in bulk', async () => {
		const [show] = await get(`${S}/series`);
		const files = await get(`${S}/episodefile?seriesId=${show.id}`);
		expect(files.map((f: { path: string }) => f.path).sort()).toEqual([
			join(SHOW, 'S01/E01-E02.mkv'),
			join(SHOW, 'S01/E03.mkv')
		]);
		const ids = files.map((f: { id: number }) => f.id);

		// An unknown id among them deletes nothing.
		const refused = await send('DELETE', `${S}/episodefile/bulk`, {
			episodeFileIds: [...ids, 999_999]
		});
		expect(refused.status).toBe(404);
		expect(testDb.db.select().from(episodeFiles).all()).toHaveLength(2);

		expect((await send('DELETE', `${S}/episodefile/bulk`, { episodeFileIds: ids })).status).toBe(
			200
		);
		expect(testDb.db.select().from(episodeFiles).all()).toHaveLength(0);
	});

	it('tells what is known about an import from before the source paths were kept', async () => {
		addHistory({
			downloadId: PACK,
			seriesId: 'show',
			episodeIds: ['e1', 'e2', 'e3'],
			grabbedAt: at(0),
			importedAt: at(10),
			importedPath: SHOW,
			episodeFileIds: ['f12', 'f3']
		});
		const { records } = await get(`${S}/history?downloadId=${PACK}&eventType=3&pageSize=1000`);
		expect(records).toHaveLength(3);
		for (const { data, episodeId } of records) {
			expect(data).not.toHaveProperty('droppedPath');
			expect(data.importedPath).toMatch(/\.mkv$/);
			const episode = await get(`${S}/episode/${episodeId}`);
			expect(Number(data.fileId)).toBe(episode.episodeFileId);
		}
	});
});

describe('history of an import that was looked at again', () => {
	it('keeps the episodes of a legacy pack when one of its files is deleted', async () => {
		addHistory({
			downloadId: PACK,
			seriesId: 'show',
			episodeIds: ['e1', 'e2', 'e3'],
			grabbedAt: at(0),
			importedAt: at(10),
			importedPath: SHOW,
			episodeFileIds: ['f12', 'f3']
		});
		const read = async () =>
			(await get(`${S}/history?downloadId=${PACK}&eventType=3&pageSize=1000`)).records;
		const before = await read();

		testDb.db.delete(episodeFiles).where(eq(episodeFiles.id, 'f3')).run();
		const after = await read();
		const idsOf = (records: { id: number; episodeId: number }[]) =>
			records.map(({ id, episodeId }) => [id, episodeId]);
		expect(idsOf(after)).toEqual(idsOf(before));
	});

	it('claims no episode that a legacy import never delivered', async () => {
		addHistory({
			downloadId: PACK,
			seriesId: 'show',
			episodeIds: ['e1', 'e2', 'e3'],
			importedAt: at(10),
			importedPath: SHOW,
			episodeFileIds: ['f12']
		});
		const { records } = await get(`${S}/history?downloadId=${PACK}&eventType=3&pageSize=1000`);
		expect(records).toHaveLength(2);
	});

	it('lists a release marked as failed, once, next to its grab and import', async () => {
		addMovieImport();
		const history = async (type: number) =>
			(await get(`${R}/history?downloadId=${MOVIE_JOB}&eventType=${type}`)).records;
		const [grab] = await history(1);
		const imports = await history(3);
		expect(await history(4)).toEqual([]);

		for (let i = 0; i < 2; i++) {
			expect((await send('POST', `${R}/history/failed/${grab.id}`)).status).toBe(200);
		}

		const failures = await history(4);
		expect(failures).toMatchObject([{ eventType: 'downloadFailed', movieId: grab.movieId }]);
		expect(failures[0].id).toBeGreaterThan(grab.id);
		expect(await history(1)).toEqual([grab]);
		expect(await history(3)).toEqual(imports);
	});

	it('lists the failure of a pack for each of its episodes', async () => {
		addPackImport();
		const { records } = await get(`${S}/history?downloadId=${PACK}&eventType=1`);
		await send('POST', `${S}/history/failed/${records[0].id}`);
		const failures = await get(`${S}/history?downloadId=${PACK}&eventType=4`);
		expect(new Set(failures.records.map((r: { episodeId: number }) => r.episodeId)).size).toBe(3);
	});
});

describe('replacing a broken movie file through the Radarr API', () => {
	it('goes from the import to a new search, step by step', async () => {
		addMovieImport();

		// 1. and 2. The import, and the file the movie holds now.
		const imported = await get(`${R}/history?downloadId=${MOVIE_JOB}&eventType=3&pageSize=1000`);
		expect(imported.records).toHaveLength(1);
		const [{ movieId, data }] = imported.records;
		expect(data.droppedPath).toBe('/downloads/movies/Movie.2020/m.mkv');
		const { movieFile } = await get(`${R}/movie/${movieId}`);
		expect(movieFile).toMatchObject({
			id: Number(data.fileId),
			movieId,
			path: data.importedPath,
			dateAdded: at(10)
		});
		expect(await get(`${R}/moviefile/${movieFile.id}`)).toEqual(movieFile);

		// 3. and 4.
		expect(await get(`${R}/queue/details?movieId=${movieId}`)).toEqual([]);
		const newest = async () =>
			(await get(`${R}/history?eventType=1&pageSize=1&movieIds=${movieId}`)).records[0];
		const since = (await newest()).id;

		// 5. and 6.
		const finishSearch = pendingSearch(searchForMovie);
		expect((await send('POST', `${R}/history/failed/${since}`, {})).status).toBe(200);
		expect(testDb.db.select().from(blocklist).all()).toMatchObject([{ title: 'Movie.2020' }]);
		const searches = async () =>
			(await get(`${R}/command`)).filter(
				(c: { name: string; status: string; body: { movieIds?: number[] } }) =>
					c.name === 'MoviesSearch' && c.status === 'started' && c.body.movieIds?.includes(movieId)
			);
		expect(await searches()).toHaveLength(1);
		await vi.waitFor(() => expect(searchForMovie).toHaveBeenCalledTimes(1));
		finishSearch();
		await vi.waitFor(async () => expect(await searches()).toHaveLength(0));

		// 7.
		addFailed('new-job', { movieId: 'movie' });
		const grab = await newest();
		expect(grab.id).toBeGreaterThan(since);
		const failures = await get(`${R}/history?downloadId=new-job&eventType=4&pageSize=1`);
		expect(failures.records[0].id).toBeGreaterThan(grab.id);

		// 8.
		expect((await send('DELETE', `${R}/moviefile/${movieFile.id}`)).status).toBe(200);
		expect(deletePhysicalFile).toHaveBeenCalledWith(movieFile.path, false, `${ROOT}/movies`);
		expect((await send('GET', `${R}/moviefile/${movieFile.id}`)).status).toBe(404);
		expect(await get(`${R}/movie/${movieId}`)).not.toHaveProperty('movieFile');
		expect(
			(await send('POST', `${R}/command`, { name: 'MoviesSearch', movieIds: [movieId] })).status
		).toBe(200);
		await vi.waitFor(() => expect(searchForMovie).toHaveBeenCalledTimes(2));
	});

	it('lists every file of several movies', async () => {
		testDb.db
			.insert(movies)
			.values({ id: 'other', tmdbId: 3, title: 'B', path: 'B', rootFolderId: 'rf-movies' })
			.run();
		testDb.db
			.insert(movieFiles)
			.values([
				{ id: 'b1', movieId: 'other', relativePath: 'B 1080p.mkv' },
				{ id: 'b2', movieId: 'other', relativePath: 'B 2160p.mkv' }
			])
			.run();
		const library = await get(`${R}/movie`);
		const query = library.map((m: { id: number }) => `movieId=${m.id}`).join('&');
		const files = await get(`${R}/moviefile?${query}`);
		expect(files.map((f: { path: string }) => f.path).sort()).toEqual(
			['B/B 1080p.mkv', 'B/B 2160p.mkv', 'Movie (2020)/Movie.mkv'].map((path) =>
				join(ROOT, 'movies', path)
			)
		);
	});

	it('omits the source path of an old import', async () => {
		addHistory({
			downloadId: MOVIE_JOB,
			movieId: 'movie',
			importedAt: at(10),
			importedPath: '/old/path.mkv',
			movieFileId: 'mf'
		});
		const { records } = await get(`${R}/history?eventType=downloadFolderImported`);
		const library = await get(`${R}/movie`);
		expect(records).toHaveLength(1);
		expect(records[0].data).toEqual({
			importedPath: '/old/path.mkv',
			fileId: String(library[0].movieFileId)
		});
	});
});

describe('GET history', () => {
	it('filters by event type number or name, and pages the newest first', async () => {
		addMovieImport();
		addFailed('later', { movieId: 'movie' });
		const types = async (query: string) =>
			(await get(`${R}/history?${query}`)).records.map((r: { eventType: string }) => r.eventType);

		expect(await types('')).toEqual([
			'downloadFailed',
			'grabbed',
			'downloadFolderImported',
			'grabbed'
		]);
		expect(await types('page=2&pageSize=3')).toEqual(['grabbed']);
		expect(await types('eventType=4')).toEqual(['downloadFailed']);
		expect(await types('eventType=Grabbed')).toEqual(['grabbed', 'grabbed']);
		expect(await types('eventType=4&eventType=3')).toEqual([
			'downloadFailed',
			'downloadFolderImported'
		]);
		expect(await types('eventType=2')).toEqual([]);
		expect(await types('downloadId=unknown')).toEqual([]);
		expect((await send('GET', `${R}/history?movieIds=x`)).status).toBe(400);
	});

	it('finds a download by the id it showed, when that id is a link with a key', async () => {
		const link = 'https://indexer.example/dl/1?apikey=SECRET';
		addFailed(link, { movieId: 'movie' });
		addQueued({ downloadId: link, movieId: 'movie' });

		const [{ downloadId }] = (await get(`${R}/queue`)).records;
		expect(downloadId).toContain('https://indexer.example/dl/1');
		expect(downloadId).not.toContain('SECRET');

		const { records } = await get(`${R}/history?downloadId=${encodeURIComponent(downloadId)}`);
		expect(records.map((r: { downloadId: string }) => r.downloadId)).toEqual([
			downloadId,
			downloadId
		]);
	});

	it('hands out ids in the order of the events, whatever is asked for first', async () => {
		addFailed('later', { movieId: 'movie' });
		addMovieImport();
		await get(`${R}/history?downloadId=later&eventType=1`);
		const { records } = await get(`${R}/history`);
		const ids = records.map((r: { id: number }) => r.id);
		expect(ids).toEqual([...ids].sort((a, b) => b - a));
	});
});

describe('refusals', () => {
	it.each([
		['GET', `${S}/episode/999999`],
		['GET', `${S}/episodefile/999999`],
		['GET', `${R}/moviefile/999999`],
		['DELETE', `${S}/episodefile/999999`],
		['DELETE', `${R}/moviefile/999999`],
		['DELETE', `${S}/queue/999999`],
		['DELETE', `${R}/queue/999999`],
		['POST', `${S}/history/failed/999999`],
		['POST', `${R}/history/failed/999999`]
	])('answers 404 to %s %s', async (method, path) => {
		expect((await send(method, path)).status).toBe(404);
		expect(forwardedKeys).toEqual([]);
		expect(searchForMovie).not.toHaveBeenCalled();
		expect(searchForEpisode).not.toHaveBeenCalled();
	});

	it('keeps the record of a file that the disk refuses to delete', async () => {
		const refusal = Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
		deletePhysicalFile.mockRejectedValueOnce(refusal).mockRejectedValueOnce(refusal);
		const [movie] = await get(`${R}/movie`);
		const [show] = await get(`${S}/series`);
		const [episodeFile] = await get(`${S}/episodefile?seriesId=${show.id}`);
		for (const path of [
			`${R}/moviefile/${movie.movieFileId}`,
			`${S}/episodefile/${episodeFile.id}`
		]) {
			const response = await send('DELETE', path);
			expect(response.status).toBe(500);
			expect(await response.json()).toEqual({ message: 'Failed to delete the file from disk' });
			expect((await send('GET', path)).status).toBe(200);
		}
		expect(
			testDb.db
				.select()
				.from(episodes)
				.all()
				.every((e) => e.hasFile)
		).toBe(true);
	});

	it('drops the record of a file that is already gone from disk', async () => {
		deletePhysicalFile.mockRejectedValueOnce(
			Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
		);
		const [show] = await get(`${S}/series`);
		const [file] = await get(`${S}/episodefile?seriesId=${show.id}`);
		expect((await send('DELETE', `${S}/episodefile/${file.id}`)).status).toBe(200);
		expect((await send('GET', `${S}/episodefile/${file.id}`)).status).toBe(404);
	});

	/** The file of the movie and the first one of the show, as DELETE paths. */
	async function filePaths() {
		const [movie] = await get(`${R}/movie`);
		const [show] = await get(`${S}/series`);
		const [episodeFile] = await get(`${S}/episodefile?seriesId=${show.id}`);
		return [`${R}/moviefile/${movie.movieFileId}`, `${S}/episodefile/${episodeFile.id}`];
	}

	it.each([
		[
			'whose storage is not mounted',
			'Root folder is empty or not available',
			() => isRootFolderAvailable.mockResolvedValueOnce(false).mockResolvedValueOnce(false)
		],
		[
			'without a root folder',
			'File has no root folder',
			() => {
				testDb.db.update(movies).set({ rootFolderId: null }).run();
				testDb.db.update(series).set({ rootFolderId: null }).run();
			}
		]
	])('keeps the record of a file %s', async (_case, message, arrange) => {
		const paths = await filePaths();
		arrange();
		for (const path of paths) {
			const response = await send('DELETE', path);
			expect(response.status).toBe(409);
			expect(await response.json()).toEqual({ message });
		}
		expect(deletePhysicalFile).not.toHaveBeenCalled();
		expect(testDb.db.select().from(movieFiles).all()).toHaveLength(1);
		expect(testDb.db.select().from(episodeFiles).all()).toHaveLength(2);
	});

	it('uses the recycle bin for both kinds of files', async () => {
		await setFileManagementSettings({
			...(await getFileManagementSettings()),
			recycleEnabled: true
		});
		try {
			for (const path of await filePaths()) expect((await send('DELETE', path)).status).toBe(200);
			expect(deletePhysicalFile.mock.calls.map(([, recycle]) => recycle)).toEqual([true, true]);
		} finally {
			testDb.db.delete(settings).run();
			invalidateFileManagementCache();
		}
	});

	it('does not fail a movie grab through the Sonarr API', async () => {
		addMovieImport();
		const { records } = await get(`${R}/history?eventType=1`);
		expect((await send('POST', `${S}/history/failed/${records[0].id}`)).status).toBe(404);
		expect(testDb.db.select().from(blocklist).all()).toHaveLength(0);
	});

	it('does not search when the release could not be blocklisted', async () => {
		addMovieImport();
		const { records } = await get(`${R}/history?eventType=1`);
		const { blocklistService } =
			await import('#lib/server/monitoring/specifications/BlocklistSpecification.js');
		const write = vi.spyOn(blocklistService, 'addToBlocklist').mockImplementation(() => {
			throw new Error('database is locked');
		});
		try {
			expect((await send('POST', `${R}/history/failed/${records[0].id}`)).status).toBe(500);
			expect(searchForMovie).not.toHaveBeenCalled();
		} finally {
			write.mockRestore();
		}
	});

	it('passes on that a folder is read-only and keeps the files', async () => {
		testDb.db.update(rootFolders).set({ readOnly: true }).run();
		const [movie] = await get(`${R}/movie`);
		const [show] = await get(`${S}/series`);
		const [episodeFile] = await get(`${S}/episodefile?seriesId=${show.id}`);
		for (const path of [
			`${R}/moviefile/${movie.movieFileId}`,
			`${S}/episodefile/${episodeFile.id}`
		]) {
			const response = await send('DELETE', path);
			expect(response.status).toBe(400);
			expect(await response.json()).toEqual({
				message: 'Cannot delete files from read-only folder'
			});
		}
		expect(deletePhysicalFile).not.toHaveBeenCalled();
		expect(testDb.db.select().from(episodeFiles).all()).toHaveLength(2);
	});

	const NEW_ROUTES = [
		['GET', `${S}/episode/1`],
		['GET', `${S}/episodefile?seriesId=1`],
		['GET', `${S}/episodefile/1`],
		['DELETE', `${S}/episodefile/1`],
		['DELETE', `${S}/episodefile/bulk`],
		['POST', `${S}/history/failed/1`],
		['DELETE', `${S}/queue/1`],
		['GET', `${S}/downloadclient/1`],
		['POST', `${S}/downloadclient/test`],
		['GET', `${R}/moviefile?movieId=1`],
		['GET', `${R}/moviefile/1`],
		['DELETE', `${R}/moviefile/1`],
		['DELETE', `${R}/moviefile/bulk`],
		['POST', `${R}/history/failed/1`],
		['DELETE', `${R}/queue/1`],
		['GET', `${R}/downloadclient/1`],
		['POST', `${R}/downloadclient/test`]
	];

	it.each(NEW_ROUTES)('hides %s %s while the compat layer is off', async (method, path) => {
		setCompat('false');
		role = 'user';
		const response = await send(method, path);
		expect(response.status).toBe(404);
		expect(await response.json()).toEqual({ message: 'Not Found' });
	});

	it.each(NEW_ROUTES)('refuses %s %s to an account that is not admin', async (method, path) => {
		role = 'user';
		expect((await send(method, path)).status).toBe(403);
	});
});

describe('GET queue/details', () => {
	it('leaves out a failed download only while a search for another release follows', async () => {
		const details = async () =>
			(await get(`${R}/queue/details`)).map((r: { downloadId: string }) => r.downloadId);
		addQueued({ downloadId: 'automatic', movieId: 'movie', status: 'failed', isAutomatic: true });
		addQueued({ downloadId: 'manual', movieId: 'movie', status: 'failed' });
		expect(await details()).toEqual(['manual']);
		await setAutoSearchGloballyPaused(true);
		try {
			expect((await details()).sort()).toEqual(['automatic', 'manual']);
		} finally {
			await setAutoSearchGloballyPaused(false);
		}
	});
});

describe('DELETE queue/{id}', () => {
	it('does not search when the release could not be blocklisted', async () => {
		addQueued({ id: 'q', movieId: 'movie' });
		const { records } = await get(`${R}/queue`);
		const { blocklistService } =
			await import('#lib/server/monitoring/specifications/BlocklistSpecification.js');
		const write = vi.spyOn(blocklistService, 'addToBlocklist').mockImplementation(() => {
			throw new Error('database is locked');
		});
		try {
			const path = `${R}/queue/${records[0].id}?removeFromClient=false&blocklist=true`;
			expect((await send('DELETE', path)).status).toBe(500);
			expect(testDb.db.select().from(blocklist).all()).toHaveLength(0);
			expect(searchForMovie).not.toHaveBeenCalled();
		} finally {
			write.mockRestore();
		}
	});

	it.each([
		['true', [['new-job', true]]],
		['false', []]
	])('removes the data as well with removeFromClient=%s', async (removeFromClient, calls) => {
		addQueued({ id: 'q', movieId: 'movie' });
		const { records } = await get(`${R}/queue`);
		const { getDownloadClientManager } =
			await import('#lib/server/downloadClients/DownloadClientManager.js');
		const removeDownload = vi.fn().mockResolvedValue(undefined);
		const client = vi
			.spyOn(getDownloadClientManager(), 'getClientInstance')
			.mockResolvedValue({ removeDownload } as never);
		try {
			const path = `${R}/queue/${records[0].id}?removeFromClient=${removeFromClient}`;
			expect((await send('DELETE', path)).status).toBe(200);
			expect(removeDownload.mock.calls).toEqual(calls);
		} finally {
			client.mockRestore();
		}
	});

	it('says so when the download client could not be reached', async () => {
		addQueued({ id: 'q', movieId: 'movie' });
		const { records } = await get(`${R}/queue`);
		const { getDownloadClientManager } =
			await import('#lib/server/downloadClients/DownloadClientManager.js');
		const client = vi.spyOn(getDownloadClientManager(), 'getClientInstance').mockResolvedValue({
			removeDownload: vi.fn().mockRejectedValue(new Error('connect ECONNREFUSED'))
		} as never);
		try {
			const response = await send('DELETE', `${R}/queue/${records[0].id}?blocklist=true`);
			expect(response.status).toBe(500);
			expect(await response.json()).toEqual({
				message: 'Removed from the queue, but the download client could not be reached'
			});
			// The release is blocklisted all the same, so a replacement is searched.
			await vi.waitFor(() => expect(searchForMovie).toHaveBeenCalledTimes(1));
		} finally {
			client.mockRestore();
		}
	});

	it.each(['downloading', 'failed'] as const)(
		'leaves a failure in the history of a blocklisted download that was %s',
		async (status) => {
			addQueued({ id: 'q', movieId: 'movie', status, addedAt: at(20) });
			if (status === 'failed') {
				// The removal turns this entry into one of its own.
				addFailed('new-job', { movieId: 'movie', title: 'New', downloadClientId: 'client' });
			}
			const { records } = await get(`${R}/queue`);
			const path = `${R}/queue/${records[0].id}?removeFromClient=false&blocklist=true`;
			expect((await send('DELETE', path)).status).toBe(200);
			const failures = await get(`${R}/history?downloadId=new-job&eventType=4`);
			expect(failures.records).toMatchObject([{ sourceTitle: 'New' }]);
		}
	);

	const remove = async (query: string) => {
		addQueued({ id: 'q', seriesId: 'show', episodeIds: ['e1', 'e2'] });
		const { records } = await get(`${S}/queue`);
		expect(records[0].episodeIds).toHaveLength(2);
		const response = await send(
			'DELETE',
			`${S}/queue/${records[0].id}?removeFromClient=false&${query}`
		);
		expect(response.status).toBe(200);
		expect(testDb.db.select().from(downloadQueue).where(eq(downloadQueue.id, 'q')).all()).toEqual(
			[]
		);
	};

	it('searches again after blocklisting, unless told to skip it', async () => {
		await remove('blocklist=true&skipRedownload=true');
		expect(testDb.db.select().from(blocklist).all()).toHaveLength(1);
		expect(searchForEpisode).not.toHaveBeenCalled();

		await remove('blocklist=true&skipRedownload=false');
		await vi.waitFor(() => expect(searchForEpisode).toHaveBeenCalledTimes(2));
	});

	it('does not search for a release that was only removed', async () => {
		await remove('blocklist=false&skipRedownload=false');
		expect(testDb.db.select().from(blocklist).all()).toHaveLength(0);
		expect(searchForEpisode).not.toHaveBeenCalled();
	});
});
