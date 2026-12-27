/**
 * Endpoint-level security tests for the request API: viewers are hard-scoped
 * to their own rows, admin mutations are admin-only, unauthenticated calls
 * 401. The DB is real; TMDB/add-orchestrator boundaries are mocked like the
 * service tests.
 */

import { describe, it, expect, afterAll, beforeEach, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import {
	createTestDb,
	destroyTestDb,
	clearTestDb,
	type TestDatabase
} from '../../../test/db-helper';
import {
	requests,
	userHiddenLibraries,
	userRequestSettings,
	settings,
	user,
	rootFolders,
	libraries,
	movies,
	series,
	seasons,
	episodes,
	downloadClients,
	downloadQueue
} from '#lib/server/db/schema.js';
import { createTestUser } from '../../../test/fixtures/auth.js';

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

vi.mock('#lib/server/library/LibraryAddService.js', () => ({
	fetchMovieDetails: vi.fn(async () => ({
		title: 'Endpoint Movie',
		poster_path: null,
		release_date: '2023-05-05',
		original_language: 'en',
		original_title: 'Endpoint Movie',
		genres: [],
		overview: ''
	})),
	fetchSeriesDetails: vi.fn(async () => ({
		name: 'Endpoint Show',
		poster_path: null,
		first_air_date: '2020-01-01',
		original_language: 'en',
		original_name: 'Endpoint Show',
		genres: [],
		seasons: [{ season_number: 1, episode_count: 2 }]
	})),
	fetchMovieExternalIds: vi.fn(async () => ({ imdbId: 'tt1' })),
	fetchSeriesExternalIds: vi.fn(async () => ({ imdbId: 'tt2', tvdbId: 9 })),
	validateRootFolder: vi.fn(async () => undefined),
	getAnimeSubtypeEnforcement: vi.fn(async () => false),
	getEffectiveScoringProfileId: vi.fn(async () => null),
	triggerMovieSearch: vi.fn(async () => ({ triggered: true })),
	triggerSeriesSearch: vi.fn(async () => ({ triggered: true }))
}));

const addMovieToLibrary = vi.hoisted(() => vi.fn());
vi.mock('#lib/server/library/add/add-movie.js', () => ({ addMovieToLibrary }));
vi.mock('#lib/server/library/add/add-series.js', () => ({ addSeriesToLibrary: vi.fn() }));
vi.mock('#lib/server/blocked-media/service.js', () => ({
	blockedMediaService: { isBlocked: vi.fn(async () => false) }
}));
// Only a series stored in another episode order is matched through TMDB.
vi.mock('#lib/server/tmdb.js', () => ({
	tmdb: {
		getTVShow: vi.fn(async () => ({
			seasons: [1, 2, 3].map((season_number) => ({ season_number, episode_count: 2 }))
		})),
		getSeason: vi.fn(async (_tmdbId: number, season: number) => ({
			episodes: [1, 2].map((episode) => ({ id: season * 1000 + episode, episode_number: episode }))
		}))
	}
}));

const { fetchSeriesDetails } = await import('#lib/server/library/LibraryAddService.js');
const { GET, POST } = await import('./+server.js');
const { GET: GET_COUNT } = await import('./count/+server.js');
const { GET: GET_MEDIA_STATUS } = await import('./media-status/+server.js');
const { DELETE } = await import('./[id]/+server.js');
const { GET: GET_REQUESTERS } = await import('./requesters/+server.js');
const { POST: POST_RETRY } = await import('./[id]/retry/+server.js');
const { GET: GET_STREAM } = await import('./stream/+server.js');
const { requestStreamEvents } = await import('#lib/server/requests/RequestStreamEvents.js');
const { POST: POST_APPROVE } = await import('./[id]/approve/+server.js');
const { POST: POST_DECLINE } = await import('./[id]/decline/+server.js');
const { POST: POST_FULFILL } = await import('./[id]/fulfill/+server.js');
const { POST: POST_BULK } = await import('./bulk/+server.js');
const { getRequestSettingsService } =
	await import('#lib/server/requests/RequestSettingsService.js');
const { getRequestAvailabilityProjector } =
	await import('#lib/server/requests/RequestAvailabilityProjector.js');

// api-helper synthesizes these exact ids for auth:'user' / auth:'admin'.
const VIEWER_ID = 'test-user-user';
const ADMIN_ID = 'test-admin-user';

afterAll(() => destroyTestDb(testDb));

beforeEach(() => {
	clearTestDb(testDb);
	testDb.db.delete(requests).run();
	testDb.db.delete(userRequestSettings).run();
	testDb.db.delete(settings).run();
	testDb.db.delete(user).run();
	testDb.db.delete(libraries).run();
	testDb.db.delete(movies).run();
	testDb.db.delete(series).run();
	testDb.db.delete(downloadQueue).run();
	testDb.db.delete(downloadClients).run();
	getRequestSettingsService().invalidateCache();
	testDb.db
		.insert(user)
		.values([
			createTestUser({ id: VIEWER_ID, username: 'viewer', email: 'v@test.local', role: 'user' }),
			createTestUser({ id: ADMIN_ID, username: 'admin', email: 'a@test.local', role: 'admin' })
		])
		.run();
	testDb.db
		.insert(rootFolders)
		.values({ id: 'rf', name: 'M', path: '/m', mediaType: 'movie' })
		.run();
	testDb.db
		.insert(libraries)
		.values({ id: 'lib', name: 'Movies', slug: 'movies', mediaType: 'movie' })
		.run();
});

/** Puts a movie in a library that is hidden from the viewer. */
function hideMovie(tmdbId: number) {
	testDb.db
		.insert(libraries)
		.values({ id: 'lib-hidden', name: 'Hidden', slug: 'hidden', mediaType: 'movie' })
		.run();
	testDb.db
		.insert(movies)
		.values({ id: 'm-hidden', tmdbId, title: 'Hidden', path: 'h', libraryId: 'lib-hidden' })
		.run();
	testDb.db
		.insert(userHiddenLibraries)
		.values({ userId: VIEWER_ID, libraryId: 'lib-hidden' })
		.run();
}

async function callJson(
	// never contravariance: any concrete RequestHandler is assignable here.
	handler: (event: never) => Response | Promise<Response>,
	method: string,
	body: unknown,
	options: { url?: string; auth?: 'admin' | 'user' | false; params?: Record<string, string> }
): Promise<{ status: number; data: any }> {
	const { callHandlerRaw, createRequest, createRequestEvent } =
		await import('../../../test/api-helper.js');
	// callHandlerRaw drives its own event; for handlers we imported directly
	// we build the event the same way so params/url are honored.
	if (options.params || options.url) {
		const request = createRequest(method, body, {
			url: options.url ?? 'http://localhost/api/requests',
			auth: options.auth ?? 'user'
		});
		const event = createRequestEvent(request, options.params ?? {}, {
			url: options.url,
			auth: options.auth ?? 'user'
		});
		const response = await handler(event as never);
		const data = await response.json().catch(() => null);
		return { status: response.status, data };
	}
	const { status, response } = await callHandlerRaw(handler as never, method, body, {
		auth: options.auth ?? 'user',
		url: options.url
	});
	const data = await response.json().catch(() => null);
	return { status, data };
}

describe('POST /api/requests', () => {
	it('lets a viewer create a request', async () => {
		const { status, data } = await callJson(
			POST,
			'POST',
			{ mediaType: 'movie', tmdbId: 99 },
			{
				auth: 'user'
			}
		);
		expect(status).toBe(201);
		expect(data.request.status).toBe('pending');
		expect(data.request.requestedBy).toBe(VIEWER_ID);
	});

	it('401s unauthenticated', async () => {
		const { status } = await callJson(
			POST,
			'POST',
			{ mediaType: 'movie', tmdbId: 99 },
			{
				auth: false
			}
		);
		expect(status).toBe(401);
	});

	it('maps quota failures to coded 403s', async () => {
		await getRequestSettingsService().saveRequestSettings({
			defaultQuotas: {
				movie: { limit: 1, days: 30 },
				tv: { limit: null, days: null },
				music: { limit: null, days: null }
			}
		});
		await callJson(POST, 'POST', { mediaType: 'movie', tmdbId: 99 }, { auth: 'user' });
		const { status, data } = await callJson(
			POST,
			'POST',
			{ mediaType: 'movie', tmdbId: 100 },
			{ auth: 'user' }
		);
		expect(status).toBe(403);
		expect(data.code).toBe('movie_quota');
	});
});

describe('GET /api/requests', () => {
	it('scopes viewers to their own rows and admins to everything', async () => {
		await callJson(POST, 'POST', { mediaType: 'movie', tmdbId: 99 }, { auth: 'user' });
		await callJson(POST, 'POST', { mediaType: 'movie', tmdbId: 100 }, { auth: 'admin' });

		const viewerView = await callJson(GET, 'GET', undefined, { auth: 'user' });
		expect(viewerView.data.requests).toHaveLength(1);
		expect(viewerView.data.requests[0].requestedBy).toBe(VIEWER_ID);

		const adminView = await callJson(GET, 'GET', undefined, { auth: 'admin' });
		expect(adminView.data.requests).toHaveLength(2);
	});
});

describe('GET /api/requests/count', () => {
	it('returns own counts + quota for viewers', async () => {
		await callJson(POST, 'POST', { mediaType: 'movie', tmdbId: 99 }, { auth: 'user' });
		const { data } = await callJson(GET_COUNT, 'GET', undefined, { auth: 'user' });
		expect(data.counts.total).toBe(1);
		expect(data.counts.pending).toBe(1);
		expect(data.quota.movie).toMatchObject({ used: 1 });
	});
});

describe('DELETE /api/requests/[id]', () => {
	it('lets the owner cancel their own pending request', async () => {
		const created = await callJson(
			POST,
			'POST',
			{ mediaType: 'movie', tmdbId: 99 },
			{
				auth: 'user'
			}
		);
		const { status, data } = await callJson(DELETE, 'DELETE', undefined, {
			auth: 'user',
			params: { id: created.data.request.id }
		});
		expect(status).toBe(200);
		expect(data.request.status).toBe('cancelled');
	});

	it('404s another viewer cancelling someone else’s request', async () => {
		const created = await callJson(
			POST,
			'POST',
			{ mediaType: 'movie', tmdbId: 99 },
			{
				auth: 'admin'
			}
		);
		const { status } = await callJson(DELETE, 'DELETE', undefined, {
			auth: 'user',
			params: { id: created.data.request.id }
		});
		expect(status).toBe(404);
	});
});

describe('admin mutations', () => {
	it('403s viewers on approve', async () => {
		const created = await callJson(
			POST,
			'POST',
			{ mediaType: 'movie', tmdbId: 99 },
			{
				auth: 'user'
			}
		);
		const { status } = await callJson(POST_APPROVE, 'POST', undefined, {
			auth: 'user',
			params: { id: created.data.request.id }
		});
		expect(status).toBe(403);
	});

	it('requires a decline reason', async () => {
		const created = await callJson(
			POST,
			'POST',
			{ mediaType: 'movie', tmdbId: 99 },
			{
				auth: 'user'
			}
		);
		const noReason = await callJson(
			POST_DECLINE,
			'POST',
			{},
			{ auth: 'admin', params: { id: created.data.request.id } }
		);
		expect([400, 422]).toContain(noReason.status);

		const withReason = await callJson(
			POST_DECLINE,
			'POST',
			{ reason: 'not available' },
			{ auth: 'admin', params: { id: created.data.request.id } }
		);
		expect(withReason.status).toBe(200);
		expect(withReason.data.request.declineReason).toBe('not available');
	});

	it('bulk decline reports per-id outcomes and enforces reason', async () => {
		const a = await callJson(POST, 'POST', { mediaType: 'movie', tmdbId: 99 }, { auth: 'user' });
		const b = await callJson(POST, 'POST', { mediaType: 'movie', tmdbId: 100 }, { auth: 'user' });

		const missingReason = await callJson(
			POST_BULK,
			'POST',
			{ ids: [a.data.request.id], action: 'decline' },
			{ auth: 'admin' }
		);
		expect(missingReason.status).toBe(400);

		const bulk = await callJson(
			POST_BULK,
			'POST',
			{
				ids: [a.data.request.id, b.data.request.id, 'missing-id'],
				action: 'decline',
				reason: 'batch cleanup'
			},
			{ auth: 'admin' }
		);
		expect(bulk.status).toBe(200);
		const okIds = bulk.data.results.filter((r: { ok: boolean }) => r.ok);
		const failedIds = bulk.data.results.filter((r: { ok: boolean }) => !r.ok);
		expect(okIds).toHaveLength(2);
		expect(failedIds).toHaveLength(1);
	});
});

describe('DELETE /api/requests/[id] - decided requests', () => {
	it('lets the owner remove their own declined request outright', async () => {
		const created = await callJson(
			POST,
			'POST',
			{ mediaType: 'movie', tmdbId: 99 },
			{ auth: 'user' }
		);
		await callJson(
			POST_DECLINE,
			'POST',
			{ reason: 'not available' },
			{ auth: 'admin', params: { id: created.data.request.id } }
		);

		const removed = await callJson(DELETE, 'DELETE', undefined, {
			auth: 'user',
			params: { id: created.data.request.id }
		});
		expect(removed.status).toBe(200);
		expect(removed.data.deleted).toBe(true);

		const rows = testDb.db.select().from(requests).all();
		expect(rows).toHaveLength(0);
	});

	it("lets an admin remove a viewer's cancelled request", async () => {
		const created = await callJson(
			POST,
			'POST',
			{ mediaType: 'movie', tmdbId: 99 },
			{ auth: 'user' }
		);
		await callJson(DELETE, 'DELETE', undefined, {
			auth: 'user',
			params: { id: created.data.request.id }
		});

		const removed = await callJson(DELETE, 'DELETE', undefined, {
			auth: 'admin',
			params: { id: created.data.request.id }
		});
		expect(removed.status).toBe(200);
		expect(removed.data.deleted).toBe(true);
	});

	it('removes a fulfilled request and keeps active ones behind invalid_status', async () => {
		const created = await callJson(
			POST,
			'POST',
			{ mediaType: 'movie', tmdbId: 99 },
			{ auth: 'user' }
		);
		const id = created.data.request.id;
		await callJson(POST_FULFILL, 'POST', undefined, { auth: 'admin', params: { id } });

		const removed = await callJson(DELETE, 'DELETE', undefined, { auth: 'user', params: { id } });
		expect(removed.status).toBe(200);
		expect(removed.data.deleted).toBe(true);

		// An approved (active, non-pending) request cannot be removed -
		// decline is the verb there. (Failed requests ARE owner-removable;
		// that's covered in the service suite.) Seed the movie row AFTER the
		// request exists (create rejects in-library titles) so approval takes
		// the existing-row branch and genuinely lands `approved` without
		// touching the mocked add orchestrator.
		const active = await callJson(
			POST,
			'POST',
			{ mediaType: 'movie', tmdbId: 100 },
			{ auth: 'user' }
		);
		testDb.db
			.insert(movies)
			.values({
				tmdbId: 100,
				title: 'Approved But Not Imported',
				path: 'Approved But Not Imported (2020)',
				libraryId: 'lib',
				rootFolderId: 'rf',
				hasFile: false
			})
			.run();
		const approved = await callJson(POST_APPROVE, 'POST', undefined, {
			auth: 'admin',
			params: { id: active.data.request.id }
		});
		expect(approved.data.request.status).toBe('approved');
		const conflict = await callJson(DELETE, 'DELETE', undefined, {
			auth: 'user',
			params: { id: active.data.request.id }
		});
		expect(conflict.status).toBe(409);
		expect(conflict.data.code).toBe('invalid_status');
	});

	it("404s a viewer removing someone else's decided request", async () => {
		const created = await callJson(
			POST,
			'POST',
			{ mediaType: 'movie', tmdbId: 99 },
			{ auth: 'admin' }
		);
		await callJson(
			POST_DECLINE,
			'POST',
			{ reason: 'nope' },
			{ auth: 'admin', params: { id: created.data.request.id } }
		);

		const removed = await callJson(DELETE, 'DELETE', undefined, {
			auth: 'user',
			params: { id: created.data.request.id }
		});
		expect(removed.status).toBe(404);
	});
});

describe('GET /api/requests/media-status', () => {
	it('401s unauthenticated and 400s on bad params', async () => {
		const unauth = await callJson(GET_MEDIA_STATUS, 'GET', undefined, {
			auth: false,
			url: 'http://localhost/api/requests/media-status?mediaType=movie&tmdbId=99'
		});
		expect(unauth.status).toBe(401);

		const bad = await callJson(GET_MEDIA_STATUS, 'GET', undefined, {
			auth: 'user',
			url: 'http://localhost/api/requests/media-status?mediaType=book&tmdbId=99'
		});
		expect(bad.status).toBe(400);
	});

	it('reports movie library state and active requests', async () => {
		const created = await callJson(
			POST,
			'POST',
			{ mediaType: 'movie', tmdbId: 99 },
			{ auth: 'user' }
		);
		expect(created.status).toBe(201);

		const empty = await callJson(GET_MEDIA_STATUS, 'GET', undefined, {
			auth: 'user',
			url: 'http://localhost/api/requests/media-status?mediaType=movie&tmdbId=42'
		});
		expect(empty.data).toMatchObject({
			success: true,
			active: false,
			inLibrary: false,
			hasFile: false
		});

		const status = await callJson(GET_MEDIA_STATUS, 'GET', undefined, {
			auth: 'user',
			url: 'http://localhost/api/requests/media-status?mediaType=movie&tmdbId=99'
		});
		expect(status.data).toMatchObject({ success: true, active: true, inLibrary: false });

		testDb.db
			.insert(movies)
			.values({
				tmdbId: 42,
				title: 'Owned',
				path: 'Owned (2020)',
				libraryId: 'lib',
				rootFolderId: 'rf',
				hasFile: true
			})
			.run();
		const owned = await callJson(GET_MEDIA_STATUS, 'GET', undefined, {
			auth: 'user',
			url: 'http://localhost/api/requests/media-status?mediaType=movie&tmdbId=42'
		});
		expect(owned.data).toMatchObject({ active: false, inLibrary: true, hasFile: true });
	});

	it('reports series active scopes and on-disk episodes', async () => {
		const created = await callJson(
			POST,
			'POST',
			{ mediaType: 'series', tmdbId: 77, seasons: [1] },
			{ auth: 'user' }
		);
		expect(created.status).toBe(201);

		const scoped = await callJson(GET_MEDIA_STATUS, 'GET', undefined, {
			auth: 'user',
			url: 'http://localhost/api/requests/media-status?mediaType=series&tmdbId=77'
		});
		expect(scoped.data.activeScopes).toEqual([{ seasons: [1], episodes: [] }]);
		expect(scoped.data.inLibrary).toBe(false);

		testDb.db
			.insert(series)
			.values({ tmdbId: 77, title: 'Show', path: 'Show', libraryId: 'lib', rootFolderId: 'rf' })
			.run();
		const show = testDb.db
			.select()
			.from(series)
			.all()
			.find((s) => s.tmdbId === 77)!;
		testDb.db
			.insert(episodes)
			.values([
				{
					seriesId: show.id,
					tmdbId: 1,
					seasonNumber: 1,
					episodeNumber: 1,
					title: 'Pilot',
					hasFile: true
				},
				{
					seriesId: show.id,
					tmdbId: 2,
					seasonNumber: 1,
					episodeNumber: 2,
					title: 'Two',
					hasFile: false
				}
			])
			.run();

		const onDisk = await callJson(GET_MEDIA_STATUS, 'GET', undefined, {
			auth: 'user',
			url: 'http://localhost/api/requests/media-status?mediaType=series&tmdbId=77'
		});
		expect(onDisk.data.availableEpisodes).toEqual(['1x1']);
	});
});

describe('requests for a series that is in the library', () => {
	/**
	 * Season 1 is complete, season 2 is monitored and wanted, season 3 is
	 * not monitored.
	 */
	beforeEach(() => {
		testDb.db
			.insert(series)
			.values({
				id: 's-77',
				tmdbId: 77,
				title: 'Show',
				path: 'Show',
				libraryId: 'lib',
				rootFolderId: 'rf',
				monitored: true
			})
			.run();
		for (const season of [1, 2, 3]) {
			testDb.db
				.insert(seasons)
				.values({
					id: `season-${season}`,
					seriesId: 's-77',
					seasonNumber: season,
					monitored: season < 3
				})
				.run();
			testDb.db
				.insert(episodes)
				.values({
					seriesId: 's-77',
					seasonId: `season-${season}`,
					tmdbId: season,
					seasonNumber: season,
					episodeNumber: 1,
					title: 'Episode',
					monitored: season < 3,
					hasFile: season === 1
				})
				.run();
		}
	});

	function requestSeries(scope: object, auth: 'user' | 'admin' = 'user') {
		vi.mocked(fetchSeriesDetails).mockResolvedValueOnce({
			name: 'Endpoint Show',
			seasons: [1, 2, 3].map((season_number) => ({ season_number, episode_count: 1 }))
		} as never);
		return callJson(POST, 'POST', { mediaType: 'series', tmdbId: 77, ...scope }, { auth });
	}

	it('refuses a complete season and a monitored season', async () => {
		const complete = await requestSeries({ seasons: [1] });
		expect(complete.status).toBe(409);
		expect(complete.data.code).toBe('already_available');

		const monitored = await requestSeries({ seasons: [2] });
		expect(monitored.status).toBe(409);
		expect(monitored.data.code).toBe('already_in_library');

		const episode = await requestSeries({ episodes: [{ seasonNumber: 2, episodeNumber: 1 }] });
		expect(episode.status).toBe(409);
		expect(episode.data.code).toBe('already_in_library');

		expect(testDb.db.select().from(requests).all()).toEqual([]);
	});

	it('takes only what is requestable out of a wider selection, and only once', async () => {
		const first = await requestSeries({ seasons: [1, 2, 3] });
		expect(first.status).toBe(201);
		expect(testDb.db.select().from(requests).all()).toMatchObject([{ seasons: [3] }]);

		const again = await requestSeries({ seasons: [3] });
		expect(again.status).toBe(409);
		expect(again.data.code).toBe('duplicate_request');
	});

	it('still lets an admin request a monitored season', async () => {
		const result = await requestSeries({ seasons: [2] }, 'admin');
		expect(result.status).toBe(201);
	});

	it('reports complete and monitored seasons in the media status', async () => {
		const status = await callJson(GET_MEDIA_STATUS, 'GET', undefined, {
			auth: 'user',
			url: 'http://localhost/api/requests/media-status?mediaType=series&tmdbId=77'
		});
		expect(status.data).toMatchObject({
			inLibrary: true,
			availableEpisodes: ['1x1'],
			monitoredEpisodes: ['2x1'],
			completeSeasons: [1],
			monitoredSeasons: [2]
		});
	});
});

describe('requests for a series stored in another episode order', () => {
	/**
	 * TMDB lists three seasons of two episodes. The library stores its season 2
	 * as season 1, its season 1 as season 2, and season 3 as the end of
	 * season 2. Stored season 1 is complete.
	 */
	beforeEach(() => {
		testDb.db
			.insert(series)
			.values({
				id: 'order',
				tmdbId: 77,
				title: 'Show',
				path: 'Show',
				libraryId: 'lib',
				rootFolderId: 'rf',
				monitored: true,
				episodeOrdering: 'tmdb_group',
				episodeGroupId: 'group'
			})
			.run();
		const stored: [season: number, tmdbIds: number[]][] = [
			[1, [2001, 2002]],
			[2, [1001, 1002, 3001, 3002]]
		];
		for (const [seasonNumber, tmdbIds] of stored) {
			const seasonId = `order-${seasonNumber}`;
			testDb.db
				.insert(seasons)
				.values({ id: seasonId, seriesId: 'order', seasonNumber, monitored: false })
				.run();
			tmdbIds.forEach((tmdbId, index) => {
				testDb.db
					.insert(episodes)
					.values({
						id: `tmdb-${tmdbId}`,
						seriesId: 'order',
						seasonId,
						tmdbId,
						seasonNumber,
						episodeNumber: index + 1,
						monitored: false,
						hasFile: seasonNumber === 1
					})
					.run();
			});
		}
	});

	function insertOrderRequest(id: string, scope: Partial<typeof requests.$inferInsert>) {
		testDb.db
			.insert(requests)
			.values({
				id,
				mediaType: 'series',
				tmdbId: 77,
				seriesId: 'order',
				title: 'Show',
				status: 'approved',
				requestedBy: VIEWER_ID,
				...scope
			})
			.run();
	}

	const statusOf = (id: string) =>
		testDb.db
			.select()
			.from(requests)
			.all()
			.find((r) => r.id === id)?.status;

	it('fulfils the request whose episodes arrived, not the one with their stored number', async () => {
		insertOrderRequest('first', { seasons: [1] });
		insertOrderRequest('second', { seasons: [2] });
		insertOrderRequest('third', { episodes: [{ seasonNumber: 3, episodeNumber: 1 }] });

		await getRequestAvailabilityProjector().runSweep();
		expect(['first', 'second', 'third'].map(statusOf)).toEqual([
			'approved',
			'fulfilled',
			'approved'
		]);

		testDb.db.update(episodes).set({ hasFile: true }).where(eq(episodes.id, 'tmdb-3001')).run();
		await getRequestAvailabilityProjector().runSweep();
		expect(statusOf('third')).toBe('fulfilled');
		expect(statusOf('first')).toBe('approved');
	});

	it('locks and refuses the seasons as TMDB numbers them', async () => {
		const status = await callJson(GET_MEDIA_STATUS, 'GET', undefined, {
			url: 'http://localhost/api/requests/media-status?mediaType=series&tmdbId=77'
		});
		expect(status.data).toMatchObject({ completeSeasons: [2], monitoredSeasons: [] });
		expect(status.data.availableEpisodes.sort()).toEqual(['2x1', '2x2']);

		vi.mocked(fetchSeriesDetails).mockResolvedValueOnce({
			name: 'Show',
			seasons: [1, 2, 3].map((season_number) => ({ season_number, episode_count: 2 }))
		} as never);
		const created = await callJson(
			POST,
			'POST',
			{ mediaType: 'series', tmdbId: 77, seasons: [1, 2] },
			{}
		);
		expect(created.status).toBe(201);
		expect(testDb.db.select().from(requests).all()).toMatchObject([{ seasons: [1] }]);
	});

	it('lists a request as partially available by the episodes it names', async () => {
		testDb.db.update(episodes).set({ hasFile: true }).where(eq(episodes.id, 'tmdb-1001')).run();
		insertOrderRequest('first', { seasons: [1] });
		insertOrderRequest('third', { seasons: [3] });

		const list = await callJson(GET, 'GET', undefined, {});
		const derived = Object.fromEntries(
			list.data.requests.map((r: { id: string; derivedStatus: string | null }) => [
				r.id,
				r.derivedStatus
			])
		);
		expect(derived).toEqual({ first: 'partially_available', third: null });
	});
});

describe('GET /api/requests - derived download states', () => {
	/** An approved movie request with a download in the queue, and a pending one. */
	async function seedDownloading() {
		testDb.db
			.insert(downloadClients)
			.values({
				id: 'client',
				name: 'Secret Client',
				implementation: 'qbittorrent',
				host: 'localhost',
				port: 8080
			})
			.run();
		const created = await callJson(POST, 'POST', { mediaType: 'movie', tmdbId: 99 }, {});
		testDb.db
			.insert(movies)
			.values({
				id: 'movie-99',
				tmdbId: 99,
				title: 'Endpoint Movie',
				path: 'Endpoint Movie (2023)',
				libraryId: 'lib',
				rootFolderId: 'rf',
				hasFile: false
			})
			.run();
		await callJson(POST_APPROVE, 'POST', undefined, {
			auth: 'admin',
			params: { id: created.data.request.id }
		});
		testDb.db
			.insert(downloadQueue)
			.values({
				downloadClientId: 'client',
				downloadId: 'abc',
				movieId: 'movie-99',
				title: 'Secret.Release.Name',
				indexerName: 'Secret Indexer',
				outputPath: '/secret/path',
				errorMessage: 'secret error',
				status: 'downloading',
				progress: '0.63'
			})
			.run();
		await callJson(POST, 'POST', { mediaType: 'movie', tmdbId: 100 }, {});
		return created.data.request.id as string;
	}

	const list = (query: string, auth: 'user' | 'admin' = 'user') =>
		callJson(GET, 'GET', undefined, { auth, url: `http://localhost/api/requests${query}` });

	it('shows a viewer the state and coarse progress and nothing about the download', async () => {
		const id = await seedDownloading();

		const { data } = await list('');

		const row = data.requests.find((r: { id: string }) => r.id === id);
		expect(row).toMatchObject({
			status: 'approved',
			derivedStatus: 'downloading',
			downloadProgress: 60
		});
		expect(JSON.stringify(data)).not.toMatch(/secret/i);
	});

	it('filters and pages on the derived state', async () => {
		const id = await seedDownloading();

		const downloading = await list('?filter=downloading', 'admin');
		expect(downloading.data.requests.map((r: { id: string }) => r.id)).toEqual([id]);

		const beyond = await list('?filter=downloading&skip=1', 'admin');
		expect(beyond.data.requests).toEqual([]);

		const partial = await list('?filter=partially_available', 'admin');
		expect(partial.data.requests).toEqual([]);

		// The stored status is untouched: the row is still an approved one.
		const approved = await list('?filter=approved', 'admin');
		expect(approved.data.requests.map((r: { id: string }) => r.id)).toEqual([id]);
	});
});

describe('GET /api/requests - paging and requester filter', () => {
	const list = (query: string, auth: 'user' | 'admin') =>
		callJson(GET, 'GET', undefined, { auth, url: `http://localhost/api/requests${query}` });
	const titlesOf = (data: { requests: { tmdbId: number }[] }) => data.requests.map((r) => r.tmdbId);

	/** Three viewer requests and one by the admin, all filed in the same instant. */
	function seed() {
		testDb.db
			.insert(requests)
			.values(
				[1, 2, 3, 4].map((n) => ({
					id: `r${n}`,
					mediaType: 'movie',
					tmdbId: n,
					title: `Title ${n}`,
					requestedBy: n === 4 ? ADMIN_ID : VIEWER_ID,
					createdAt: '2026-01-01T00:00:00.000Z'
				}))
			)
			.run();
	}

	it('pages through every row once and reports the total', async () => {
		seed();

		const first = await list('?take=3', 'admin');
		const second = await list('?take=3&skip=3', 'admin');

		expect(first.data).toMatchObject({ total: 4, hasMore: true });
		expect(second.data).toMatchObject({ total: 4, hasMore: false });
		expect([...titlesOf(first.data), ...titlesOf(second.data)].sort()).toEqual([1, 2, 3, 4]);
	});

	it('counts only what a viewer may see', async () => {
		seed();

		const { data } = await list('?take=1', 'user');

		expect(data).toMatchObject({ total: 3, hasMore: true });
	});

	it('lets an admin narrow the list to one requester', async () => {
		seed();

		const { data } = await list(`?requestedBy=${ADMIN_ID}`, 'admin');

		expect(titlesOf(data)).toEqual([4]);
		expect(data.total).toBe(1);
	});

	it('ignores the requester filter of a viewer', async () => {
		seed();

		const { data } = await list(`?requestedBy=${ADMIN_ID}`, 'user');

		expect(titlesOf(data).sort()).toEqual([1, 2, 3]);
		expect(data.total).toBe(3);
	});

	it('lists the requesters for admins only', async () => {
		seed();
		const call = (auth: 'user' | 'admin' | false) =>
			callJson(GET_REQUESTERS, 'GET', undefined, {
				auth,
				url: 'http://localhost/api/requests/requesters'
			});

		expect((await call(false)).status).toBe(401);
		expect((await call('user')).status).toBe(403);
		const { data } = await call('admin');
		expect(data.requesters.map((r: { id: string }) => r.id).sort()).toEqual(
			[ADMIN_ID, VIEWER_ID].sort()
		);
	});
});

describe('GET /api/requests - a derived filter and paging together', () => {
	it('returns the second page of the matching rows and their total', async () => {
		testDb.db
			.insert(downloadClients)
			.values({
				id: 'client',
				name: 'Client',
				implementation: 'qbittorrent',
				host: 'localhost',
				port: 8080
			})
			.run();
		// Five approved requests, newest first by number; 1, 3 and 5 are downloading.
		for (const n of [1, 2, 3, 4, 5]) {
			testDb.db
				.insert(movies)
				.values({
					id: `movie-${n}`,
					tmdbId: n,
					title: `Title ${n}`,
					path: `Title ${n}`,
					libraryId: 'lib',
					rootFolderId: 'rf'
				})
				.run();
			testDb.db
				.insert(requests)
				.values({
					id: `r${n}`,
					mediaType: 'movie',
					tmdbId: n,
					movieId: `movie-${n}`,
					title: `Title ${n}`,
					status: 'approved',
					requestedBy: VIEWER_ID,
					createdAt: `2026-01-0${n}T00:00:00.000Z`
				})
				.run();
			if (n % 2 === 1) {
				testDb.db
					.insert(downloadQueue)
					.values({
						downloadClientId: 'client',
						downloadId: `dl-${n}`,
						movieId: `movie-${n}`,
						title: 'Release',
						status: 'downloading'
					})
					.run();
			}
		}

		const { data } = await callJson(GET, 'GET', undefined, {
			auth: 'admin',
			url: 'http://localhost/api/requests?filter=downloading&take=2&skip=2'
		});

		expect(data.requests.map((r: { id: string }) => r.id)).toEqual(['r1']);
		expect(data).toMatchObject({ total: 3, hasMore: false });
	});
});

describe('requests visibility setting', () => {
	const list = (query: string, auth: 'user' | 'admin') =>
		callJson(GET, 'GET', undefined, { auth, url: `http://localhost/api/requests${query}` });
	const share = (on: boolean) =>
		getRequestSettingsService().saveRequestSettings({ viewersSeeAllRequests: on });

	/** The viewer's own request and a declined one of the admin, full of detail. */
	function seed() {
		const detail = {
			mediaType: 'movie',
			decidedBy: ADMIN_ID,
			declineReason: 'private reason',
			failureReason: '/private/path',
			scoringProfileId: null,
			desiredResolution: '1080p' as const,
			autoApproved: true,
			createdAt: '2026-01-01T00:00:00.000Z'
		};
		testDb.db
			.insert(requests)
			.values([
				{ ...detail, id: 'mine', tmdbId: 1, title: 'Mine', requestedBy: VIEWER_ID },
				{
					...detail,
					id: 'theirs',
					tmdbId: 2,
					title: 'Theirs',
					status: 'declined',
					requestedBy: ADMIN_ID
				}
			])
			.run();
	}

	const byId = (data: { requests: Array<Record<string, unknown>> }) =>
		Object.fromEntries(data.requests.map((r) => [r.id as string, r]));

	it('is off by default', async () => {
		expect((await getRequestSettingsService().getRequestSettings()).viewersSeeAllRequests).toBe(
			false
		);
	});

	it.each(['user', 'admin'] as const)(
		'setting off: scope=all changes nothing for a %s',
		async (role) => {
			seed();

			const plain = await list('', role);
			const asked = await list('?scope=all', role);

			expect(asked.data).toEqual(plain.data);
			expect(Object.keys(byId(plain.data)).sort()).toEqual(
				role === 'admin' ? ['mine', 'theirs'] : ['mine']
			);
			expect(plain.data.requests[0]).not.toHaveProperty('own');
		}
	);

	it('setting on: an admin gets the same answer as with it off', async () => {
		seed();
		const off = await list('?scope=all', 'admin');
		await share(true);

		expect((await list('?scope=all', 'admin')).data).toEqual(off.data);
	});

	it('setting on: a viewer who does not ask for all gets the same answer as with it off', async () => {
		seed();
		const off = await list('', 'user');
		await share(true);

		expect((await list('', 'user')).data).toEqual(off.data);
	});

	it('setting on: what others asked for in a hidden library is left out and not counted', async () => {
		seed();
		await share(true);
		hideMovie(2);

		const { data } = await list('?scope=all', 'user');
		expect(Object.keys(byId(data))).toEqual(['mine']);
		expect(data.total).toBe(1);
		expect((await list('', 'admin')).data.total).toBe(2);
	});

	it('refuses a request for a title in a hidden library without saying that it is there', async () => {
		hideMovie(77);
		const { status, data } = await callJson(
			POST,
			'POST',
			{ mediaType: 'movie', tmdbId: 77 },
			{ auth: 'user' }
		);
		expect(status).toBe(403);
		expect(data.code).toBe('blocked_media');
		expect(testDb.db.select().from(requests).all()).toEqual([]);
	});

	it('setting on: a viewer reads all, without the private fields of others', async () => {
		seed();
		// The ceiling a requester had when asking is theirs, not everybody's.
		testDb.db.update(requests).set({ maxResolution: '720p' }).run();
		// What an album request carries: only its catalogue id is for everybody.
		testDb.db
			.update(requests)
			.set({ deezerAlbumId: '9', artistName: 'Test Artist', primaryType: 'album' })
			.run();
		await share(true);

		const { data } = await list('?scope=all', 'user');
		const rows = byId(data);

		expect(data.total).toBe(2);
		expect(rows.theirs).toMatchObject({
			own: false,
			title: 'Theirs',
			status: 'declined',
			requestedByName: expect.any(String),
			requestedBy: null,
			decidedBy: null,
			decidedByName: null,
			declineReason: null,
			failureReason: null,
			autoApproved: false,
			desiredResolution: null
		});
		expect(JSON.stringify(rows.theirs)).not.toMatch(/private|test-admin-user/);
		expect(rows.theirs).not.toHaveProperty('maxResolution');
		expect(rows.theirs).toHaveProperty('deezerAlbumId', '9');
		expect(rows.theirs).not.toHaveProperty('artistName');
		expect(rows.theirs).not.toHaveProperty('primaryType');
		// Every key that goes out: a field added to the shared row has to be listed here.
		expect(Object.keys(rows.theirs).sort()).toEqual([
			'albumId',
			'autoApproved',
			'coverUrl',
			'createdAt',
			'decidedAt',
			'decidedBy',
			'decidedByName',
			'declineReason',
			'deezerAlbumId',
			'derivedStatus',
			'desiredResolution',
			'downloadProgress',
			'episodes',
			'expiresAt',
			'failureReason',
			'fulfilledAt',
			'id',
			'mbid',
			'mediaType',
			'movieId',
			'own',
			'posterPath',
			'requestedBy',
			'requestedByName',
			'scoringProfileId',
			'scoringProfileName',
			'seasons',
			'seriesId',
			'status',
			'streamNow',
			'title',
			'tmdbId',
			'updatedAt',
			'year'
		]);
		expect(rows.mine).toMatchObject({
			own: true,
			declineReason: 'private reason',
			maxResolution: '720p'
		});
	});

	it('setting on: a viewer sees the derived state of other people, and no more', async () => {
		seed();
		testDb.db
			.insert(downloadClients)
			.values({
				id: 'client',
				name: 'Secret Client',
				implementation: 'qbittorrent',
				host: 'localhost',
				port: 8080
			})
			.run();
		testDb.db
			.insert(movies)
			.values({
				id: 'movie-5',
				tmdbId: 5,
				title: 'Coming',
				path: 'Coming',
				libraryId: 'lib',
				rootFolderId: 'rf'
			})
			.run();
		testDb.db
			.insert(series)
			.values({
				id: 'show-6',
				tmdbId: 6,
				title: 'Show',
				path: 'Show',
				libraryId: 'lib',
				rootFolderId: 'rf'
			})
			.run();
		testDb.db
			.insert(episodes)
			.values(
				[1, 2].map((n) => ({
					seriesId: 'show-6',
					seasonNumber: 1,
					episodeNumber: n,
					hasFile: n === 1
				}))
			)
			.run();
		testDb.db
			.insert(downloadQueue)
			.values({
				downloadClientId: 'client',
				downloadId: 'secret-hash',
				movieId: 'movie-5',
				title: 'Secret.Release',
				indexerName: 'Secret Indexer',
				outputPath: '/secret/path',
				errorMessage: 'secret error',
				status: 'downloading',
				progress: '0.37'
			})
			.run();
		const detail = {
			status: 'approved',
			requestedBy: ADMIN_ID,
			decidedBy: ADMIN_ID,
			failureReason: '/private/path',
			declineReason: 'private reason',
			autoApproved: true,
			streamNow: true
		};
		testDb.db
			.insert(requests)
			.values([
				{
					...detail,
					id: 'coming',
					mediaType: 'movie',
					tmdbId: 5,
					movieId: 'movie-5',
					title: 'Coming'
				},
				{
					...detail,
					id: 'show',
					mediaType: 'series',
					tmdbId: 6,
					seriesId: 'show-6',
					seasons: [1],
					title: 'Show'
				}
			])
			.run();
		await share(true);
		const hidden = {
			own: false,
			requestedBy: null,
			decidedBy: null,
			decidedByName: null,
			declineReason: null,
			failureReason: null,
			scoringProfileId: null,
			desiredResolution: null,
			scoringProfileName: null,
			streamNow: false,
			autoApproved: false,
			expiresAt: null
		};

		const { data } = await list('?scope=all', 'user');
		const rows = byId(data);

		expect(rows.coming).toMatchObject({
			...hidden,
			derivedStatus: 'downloading',
			downloadProgress: 30
		});
		expect(rows.show).toMatchObject({
			...hidden,
			derivedStatus: 'partially_available',
			downloadProgress: null
		});
		expect(JSON.stringify([rows.coming, rows.show])).not.toMatch(/secret|private|test-admin/i);

		const filtered = await list('?scope=all&filter=downloading', 'user');
		expect(Object.keys(byId(filtered.data))).toEqual(['coming']);
		expect(filtered.data.total).toBe(1);
	});

	it('setting on: every action keeps its rule', async () => {
		seed();
		testDb.db
			.insert(requests)
			.values({
				id: 'open',
				mediaType: 'movie',
				tmdbId: 3,
				title: 'Open',
				requestedBy: ADMIN_ID
			})
			.run();
		await share(true);
		const before = testDb.db.select().from(requests).all();
		const act = (handler: (event: never) => Response | Promise<Response>, body?: unknown) =>
			callJson(handler, 'POST', body, { auth: 'user', params: { id: 'open' } });

		for (const id of ['open', 'theirs']) {
			const removed = await callJson(DELETE, 'DELETE', undefined, {
				auth: 'user',
				params: { id }
			});
			expect(removed.status).toBe(404);
		}
		expect((await act(POST_APPROVE)).status).toBe(403);
		expect((await act(POST_DECLINE, { reason: 'no' })).status).toBe(403);
		expect((await act(POST_RETRY)).status).toBe(403);
		expect((await act(POST_FULFILL)).status).toBe(403);
		expect((await act(POST_BULK, { ids: ['open'], action: 'approve' })).status).toBe(403);
		expect(testDb.db.select().from(requests).all()).toEqual(before);
	});

	it.each([false, true])('counts stay the viewer own with the setting %s', async (on) => {
		seed();
		await share(on);

		const { data } = await callJson(GET_COUNT, 'GET', undefined, { auth: 'user' });

		expect(data.counts.total).toBe(1);
	});

	/** The request ids a stream delivers for the events `emit` fires. */
	async function heard(query: string, auth: 'user' | 'admin') {
		const { createRequest, createRequestEvent } = await import('../../../test/api-helper.js');
		const url = `http://localhost/api/requests/stream${query}`;
		const response = await GET_STREAM(
			createRequestEvent(createRequest('GET', undefined, { url, auth }), {}, { url, auth }) as never
		);
		const reader = response.body!.getReader();
		const timestamp = new Date().toISOString();
		requestStreamEvents.emitRefresh({ requesterId: ADMIN_ID, requestId: 'theirs', timestamp });
		requestStreamEvents.emitRefresh({
			requesterId: ADMIN_ID,
			requestId: 'their-notification',
			notificationForUserIds: [ADMIN_ID],
			timestamp
		});
		await new Promise((resolve) => setTimeout(resolve, 20));
		// Own events are forwarded at once, so this one closes the sequence.
		requestStreamEvents.emitRefresh({
			requesterId: auth === 'admin' ? ADMIN_ID : VIEWER_ID,
			requestId: 'last',
			timestamp
		});
		let text = '';
		while (!text.includes('"last"')) {
			const { value, done } = await reader.read();
			if (done) break;
			text += typeof value === 'string' ? value : new TextDecoder().decode(value);
		}
		await reader.cancel();
		return [...text.matchAll(/"requestId":"([^"]+)"/g)].map((match) => match[1]);
	}

	it.each([
		[false, '', 'user', ['last']],
		[false, '?scope=all', 'user', ['last']],
		[true, '', 'user', ['last']],
		[true, '?scope=all', 'user', ['theirs', 'last']],
		[false, '', 'admin', ['theirs', 'their-notification', 'last']],
		[true, '?scope=all', 'admin', ['theirs', 'their-notification', 'last']]
	] as const)('stream: setting %s, query "%s", %s', async (on, query, auth, expected) => {
		await share(on);

		expect(await heard(query, auth)).toEqual(expected);
	});
});
