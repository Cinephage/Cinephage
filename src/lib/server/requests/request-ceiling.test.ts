/**
 * The ceiling of a requester on a title that was in the library before the
 * request. Runs the real approval and the real grab decision against a real
 * database; TMDB, scoring, the search and the download client are mocked.
 */

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import {
	createTestDb,
	destroyTestDb,
	clearTestDb,
	type TestDatabase
} from '../../../test/db-helper';
import {
	acquisitionIntents,
	acquisitionReservations,
	episodeFiles,
	episodes,
	movieFiles,
	movies,
	requests,
	rootFolders,
	seasons,
	series,
	settings,
	user
} from '#lib/server/db/schema.js';
import type { DesiredQuality } from '#lib/types/library.js';
import { createTestUser } from '../../../test/fixtures/auth.js';

const testDb: TestDatabase = createTestDb();

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	},
	get sqlite() {
		return testDb.sqlite;
	}
}));

vi.mock('#lib/server/tmdb.js', () => ({
	tmdb: {
		// TMDB's episode ids are <season>00<episode>.
		getSeason: vi.fn(async (_tmdbId: number, season: number) => ({
			episodes: [1, 2].map((episode) => ({ id: season * 1000 + episode, episode_number: episode }))
		}))
	}
}));

vi.mock('#lib/server/quality/QualityFilter.js', () => ({
	qualityFilter: {
		getProfile: vi.fn(async () => null),
		getDefaultScoringProfile: vi.fn(async () => ({
			id: 'balanced',
			name: 'Balanced',
			minScore: 0,
			upgradesAllowed: true,
			formatScores: { 'resolution-2160p': 200, 'resolution-1080p': 100 },
			allowedProtocols: ['torrent']
		})),
		calculateEnhancedScore: vi.fn((parsed: { resolution?: string }) => ({
			scoringResult: {
				resolution: parsed.resolution,
				totalScore: parsed.resolution === '2160p' ? 200 : 100,
				matchedFormats: [],
				breakdown: {},
				meetsMinimum: true,
				isBanned: false,
				bannedReasons: [],
				sizeRejected: false,
				protocolRejected: false
			}
		}))
	}
}));

vi.mock('#lib/server/downloads/handlers/TorrentHandler.js', () => ({
	TorrentHandler: class {
		async handle() {
			return { success: true, hash: 'hash', clientId: 'client', clientName: 'Client' };
		}
	}
}));

vi.mock('#lib/server/blocked-media/service.js', () => ({
	blockedMediaService: { isBlocked: vi.fn(async () => false) }
}));

const triggerSeriesSearch = vi.hoisted(() => vi.fn());
const triggerMovieSearch = vi.hoisted(() => vi.fn());
vi.mock('#lib/server/library/LibraryAddService.js', () => ({
	fetchMovieDetails: vi.fn(async () => ({ title: 'Test Movie', genres: [] })),
	fetchSeriesDetails: vi.fn(async () => ({
		name: 'Test Show',
		genres: [],
		seasons: [1, 2, 3].map((season_number) => ({ season_number, episode_count: 2 }))
	})),
	triggerMovieSearch,
	triggerSeriesSearch
}));

const { SCOPE_RETRY_MS, SCOPE_TIMEOUT_MS } = await import('./request-ceiling.js');
const { getRequestService } = await import('./RequestService.js');
const { getRequestSettingsService } = await import('./RequestSettingsService.js');
const { grabService } = await import('#lib/server/downloads/GrabService.js');
const { tmdb } = await import('#lib/server/tmdb.js');

const BEFORE = '2026-01-01T00:00:00.000Z';
const DECIDED = '2026-02-01T00:00:00.000Z';
const AFTER = '2026-03-01T00:00:00.000Z';

afterAll(() => destroyTestDb(testDb));

beforeEach(() => {
	for (const table of [acquisitionReservations, acquisitionIntents, requests, settings]) {
		testDb.db.delete(table).run();
	}
	clearTestDb(testDb);
	testDb.db.delete(user).run();
	getRequestSettingsService().invalidateCache();
	vi.clearAllMocks();
	triggerSeriesSearch.mockResolvedValue({ triggered: true });
	triggerMovieSearch.mockResolvedValue({ triggered: true });

	for (const [id, role] of [
		['admin', 'admin'],
		['viewer', 'user']
	]) {
		testDb.db
			.insert(user)
			.values(createTestUser({ id, username: id, email: `${id}@test.local`, role }))
			.run();
	}
	for (const mediaType of ['movie', 'tv']) {
		testDb.db
			.insert(rootFolders)
			.values({ id: mediaType, name: mediaType, path: `/${mediaType}`, mediaType, isDefault: true })
			.onConflictDoNothing()
			.run();
	}
});

/** Three seasons of two episodes, `<season>x<episode>`, none of them wanted. */
function insertSeries(values: Partial<typeof series.$inferInsert> = {}) {
	testDb.db
		.insert(series)
		.values({
			id: 'show',
			tmdbId: 77,
			title: 'Test Show',
			path: 'Test Show',
			monitored: true,
			added: BEFORE,
			...values
		})
		.run();
	for (const seasonNumber of [1, 2, 3]) {
		const seasonId = `season-${seasonNumber}`;
		testDb.db
			.insert(seasons)
			.values({ id: seasonId, seriesId: 'show', seasonNumber, monitored: false })
			.run();
		for (const episodeNumber of [1, 2]) {
			testDb.db
				.insert(episodes)
				.values({
					id: `${seasonNumber}x${episodeNumber}`,
					seriesId: 'show',
					seasonId,
					tmdbId: seasonNumber * 1000 + episodeNumber,
					seasonNumber,
					episodeNumber,
					airDate: '2020-01-01',
					monitored: false
				})
				.run();
		}
	}
}

function insertFile(episodeId: string, dateAdded: string) {
	testDb.db
		.insert(episodeFiles)
		.values({
			seriesId: 'show',
			seasonNumber: Number(episodeId[0]),
			episodeIds: [episodeId],
			relativePath: `Test.Show.S0${episodeId[0]}E0${episodeId[2]}.1080p.WEB-DL-GRP.mkv`,
			quality: { resolution: '1080p' },
			dateAdded
		})
		.run();
	testDb.sqlite.prepare('UPDATE episodes SET has_file = 1 WHERE id = ?').run(episodeId);
}

function insertRequest(values: Partial<typeof requests.$inferInsert>) {
	testDb.db
		.insert(requests)
		.values({
			mediaType: 'series',
			tmdbId: 77,
			seriesId: 'show',
			title: 'Test Show',
			status: 'approved',
			requestedBy: 'viewer',
			maxResolution: '1080p',
			decidedAt: DECIDED,
			...values
		})
		.run();
}

const options = {
	force: false,
	skipBlocklist: true,
	isAutomatic: true,
	allowSidegrade: false,
	skipDelay: true
};

/** Whether the release would be taken; nothing stays reserved. */
async function takes(
	name: string,
	resolution: DesiredQuality,
	ids: string[],
	force = false
): Promise<boolean> {
	const result = await grabService.grab({
		release: {
			title: `Test.Show.${name}.${resolution}.WEB-DL.DDP5.1.H.264-GRP`,
			protocol: 'torrent',
			size: 2_000_000_000
		},
		target:
			ids.length === 1
				? { type: 'episode', episodeId: ids[0], seriesId: 'show' }
				: { type: 'series', seriesId: 'show', episodeIds: ids },
		// As the upgrade searches do, for an episode that has a file.
		options: { ...options, force, isUpgrade: true }
	});
	testDb.db.delete(acquisitionReservations).run();
	testDb.db.delete(acquisitionIntents).run();
	if (!result.success) {
		expect(result.decision.rejectionType).toBe('desired_quality');
		expect(result.decision.reason).toContain('of an open request');
	}
	return result.success;
}

describe('the ceiling of a request for more of a series', () => {
	it('holds in the search the approval starts and leaves the series alone', async () => {
		insertSeries();
		await getRequestSettingsService().saveRequestSettings({ maxResolution: '1080p' });
		const taken: Record<string, boolean> = {};
		triggerSeriesSearch.mockImplementationOnce(async () => {
			taken['2160p'] = await takes('S02E01', '2160p', ['2x1']);
			taken['1080p'] = await takes('S02E01', '1080p', ['2x1']);
			return { triggered: true };
		});

		const request = await getRequestService().create(
			{ id: 'viewer', role: 'user' },
			{ mediaType: 'series', tmdbId: 77, seasons: [2] }
		);
		const approved = await getRequestService().approve(request.id, { id: 'admin', role: 'admin' });

		expect(approved.status).toBe('approved');
		expect(taken).toEqual({ '2160p': false, '1080p': true });
		expect(testDb.db.select().from(series).get()!.maxResolution).toBeNull();
	});

	it('holds for later searches of what the request covers, and for nothing else', async () => {
		insertSeries();
		insertRequest({ seasons: [2], episodes: [{ seasonNumber: 3, episodeNumber: 1 }] });

		expect(await takes('S02E02', '2160p', ['2x2'])).toBe(false);
		expect(await takes('S03E01', '2160p', ['3x1'])).toBe(false);
		expect(await takes('S03E02', '2160p', ['3x2'])).toBe(true);
		expect(await takes('S01', '2160p', ['1x1', '1x2'])).toBe(true);
	});

	it('holds for a pack that brings something of the request', async () => {
		insertSeries();
		insertRequest({ seasons: [2] });
		const both = ['1x1', '1x2', '2x1', '2x2'];

		expect(await takes('S01-S02', '2160p', both)).toBe(false);
		expect(await takes('S01-S02', '1080p', both)).toBe(true);
	});

	it('is the lowest one of the requests concerned', async () => {
		insertSeries();
		insertRequest({ seasons: [1], maxResolution: '720p' });
		insertRequest({ seasons: [2], maxResolution: '1080p' });

		expect(await takes('S01-S02', '1080p', ['1x1', '2x1'])).toBe(false);
		expect(await takes('S01-S02', '720p', ['1x1', '2x1'])).toBe(true);
		expect(await takes('S02E01', '1080p', ['2x1'])).toBe(true);
	});

	it('is not lifted by a request without one', async () => {
		insertSeries();
		insertRequest({ seasons: [1], maxResolution: null });
		insertRequest({ seasons: [2] });

		expect(await takes('S01-S02', '2160p', ['1x1', '2x1'])).toBe(false);
		expect(await takes('S01E01', '2160p', ['1x1'])).toBe(true);
	});

	it('is not even looked up for a release picked by hand', async () => {
		insertSeries({ episodeOrdering: 'tmdb_group', episodeGroupId: 'group' });
		insertRequest({ seasons: [2] });

		expect(await takes('S02E01', '2160p', ['2x1'], true)).toBe(true);
		expect(tmdb.getSeason).not.toHaveBeenCalled();
	});

	it.each(['pending', 'declined', 'fulfilled'])('does not hold while %s', async (status) => {
		insertSeries();
		insertRequest({ seasons: [2], status });

		expect(await takes('S02E01', '2160p', ['2x1'])).toBe(true);
	});

	it('leaves upgrades alone of a file that was there before', async () => {
		insertSeries();
		insertRequest({ seasons: [2] });
		insertFile('2x1', BEFORE);
		insertFile('2x2', AFTER);

		expect(await takes('S02E01', '2160p', ['2x1'])).toBe(true);
		expect(await takes('S02E02', '2160p', ['2x2'])).toBe(false);
	});

	it('does not overrule the ceiling of a series the request added', async () => {
		insertSeries({ added: AFTER });
		insertRequest({ seasons: [2] });

		expect(await takes('S02E01', '2160p', ['2x1'])).toBe(true);
	});

	it('follows the episodes of a series stored in another order', async () => {
		insertSeries({ episodeOrdering: 'tmdb_group', episodeGroupId: 'group' });
		// Stored season 1 holds what TMDB calls season 2, and the other way round.
		testDb.sqlite.exec(`
			UPDATE episodes SET tmdb_id = tmdb_id + 9000;
			UPDATE episodes SET tmdb_id = 2000 + episode_number WHERE season_number = 1;
			UPDATE episodes SET tmdb_id = 1000 + episode_number WHERE season_number = 2;
		`);
		insertRequest({ seasons: [2] });

		expect(await takes('S01E01', '2160p', ['1x1'])).toBe(false);
		expect(await takes('S02E01', '2160p', ['2x1'])).toBe(true);

		// Without TMDB nobody can tell which episodes are meant.
		vi.mocked(tmdb.getSeason).mockRejectedValueOnce(new Error('timeout'));
		expect(await takes('S02E01', '2160p', ['2x1'])).toBe(false);
	});

	it('leaves the rest of such a series alone if a requested episode has no row', async () => {
		insertSeries({ episodeOrdering: 'tmdb_group', episodeGroupId: 'group' });
		testDb.db.delete(episodes).where(eq(episodes.id, '2x2')).run();
		insertRequest({ episodes: [{ seasonNumber: 2, episodeNumber: 2 }] });

		expect(await takes('S03E01', '2160p', ['3x1'])).toBe(true);
		expect(tmdb.getSeason).toHaveBeenCalledWith(77, 2);
	});

	it('does not wait long for TMDB, and holds for the whole series then', async () => {
		insertSeries({ episodeOrdering: 'tmdb_group', episodeGroupId: 'group' });
		insertRequest({ seasons: [2] });
		vi.useFakeTimers();
		try {
			vi.mocked(tmdb.getSeason).mockReturnValueOnce(new Promise(() => {}));
			const first = takes('S03E01', '2160p', ['3x1']);
			await vi.advanceTimersByTimeAsync(SCOPE_TIMEOUT_MS);
			expect(await first).toBe(false);

			// The next releases of the search do not wait again.
			expect(await takes('S03E01', '2160p', ['3x1'])).toBe(false);
			expect(await takes('S03E01', '1080p', ['3x1'])).toBe(true);
			expect(tmdb.getSeason).toHaveBeenCalledTimes(1);

			await vi.advanceTimersByTimeAsync(SCOPE_RETRY_MS);
			expect(await takes('S03E01', '2160p', ['3x1'])).toBe(true);
			expect(tmdb.getSeason).toHaveBeenCalledTimes(2);
		} finally {
			vi.useRealTimers();
		}
	});
});

describe('the ceiling of a request for an unmonitored movie', () => {
	function insertMovie(values: Partial<typeof movies.$inferInsert> = {}) {
		testDb.db
			.insert(movies)
			.values({
				id: 'movie',
				tmdbId: 42,
				title: 'Test Movie',
				path: 'Test Movie',
				monitored: false,
				added: BEFORE,
				...values
			})
			.run();
	}

	async function takesMovie(resolution: DesiredQuality) {
		const result = await grabService.grab({
			release: {
				title: `Test.Movie.${resolution}.WEB-DL.DDP5.1.H.264-GRP`,
				protocol: 'torrent',
				size: 5_000_000_000
			},
			target: { type: 'movie', movieId: 'movie' },
			options
		});
		testDb.db.delete(acquisitionReservations).run();
		testDb.db.delete(acquisitionIntents).run();
		return result.success;
	}

	it('holds while the request is open and leaves the movie alone', async () => {
		insertMovie();
		await getRequestSettingsService().saveRequestSettings({ maxResolution: '1080p' });
		const request = await getRequestService().create(
			{ id: 'viewer', role: 'user' },
			{ mediaType: 'movie', tmdbId: 42 }
		);
		await getRequestService().approve(request.id, { id: 'admin', role: 'admin' });

		expect(triggerMovieSearch).toHaveBeenCalled();
		expect(await takesMovie('2160p')).toBe(false);
		expect(await takesMovie('1080p')).toBe(true);
		expect(testDb.db.select().from(movies).get()!.maxResolution).toBeNull();

		testDb.db.update(requests).set({ status: 'fulfilled' }).run();
		expect(await takesMovie('2160p')).toBe(true);
	});

	it('is the lowest one of the open requests', async () => {
		insertMovie();
		const movie = { mediaType: 'movie', tmdbId: 42, seriesId: null, movieId: 'movie' } as const;
		insertRequest({ ...movie, maxResolution: '1080p' });
		insertRequest({ ...movie, maxResolution: '720p' });

		expect(await takesMovie('1080p')).toBe(false);
		expect(await takesMovie('720p')).toBe(true);
	});

	// A limit, not a wish: the ceiling ends with the request.
	it('no longer holds for the other resolutions once the request is fulfilled', async () => {
		insertMovie({ desiredQualities: ['1080p', '2160p'], monitored: true });
		insertRequest({ mediaType: 'movie', tmdbId: 42, seriesId: null, movieId: 'movie' });
		expect(await takesMovie('2160p')).toBe(false);

		testDb.db
			.insert(movieFiles)
			.values({
				movieId: 'movie',
				relativePath: 'Test.Movie.1080p.WEB-DL-GRP.mkv',
				quality: { resolution: '1080p' }
			})
			.run();
		testDb.db.update(movies).set({ hasFile: true }).run();
		await getRequestService().advanceFulfilledByMedia('movie', 42);

		expect(testDb.db.select().from(requests).get()!.status).toBe('fulfilled');
		expect(await takesMovie('2160p')).toBe(true);
	});

	it('does not overrule the ceiling of a movie the request added', async () => {
		insertMovie({ added: AFTER });
		insertRequest({ mediaType: 'movie', tmdbId: 42, seriesId: null, movieId: 'movie' });

		expect(await takesMovie('2160p')).toBe(true);
	});
});
