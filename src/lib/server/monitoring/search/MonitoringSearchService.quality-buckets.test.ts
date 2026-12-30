/**
 * Multi-quality bucket search tests for MonitoringSearchService.
 *
 * Uses a real in-memory DB (createTestDb) per AGENTS.md guidance and mocks only
 * the external collaborators (IndexerManager, GrabService, AlternateTitleService).
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import { createTestDb, destroyTestDb, type TestDatabase } from '../../../../test/db-helper.js';
import {
	monitoringHistory,
	movies,
	movieFiles,
	releaseEvents,
	rootFolders,
	scoringProfiles
} from '#lib/server/db/schema.js';
import { eq } from 'drizzle-orm';
import { createSearchRelease, createGrabResponse } from '../../../../test/fixtures/releases.js';

const testDb: TestDatabase = createTestDb();

// Real DB backing the service and the resolver.
vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	}
}));

const searchEnhancedMock = vi.hoisted(() => vi.fn());
const grabMock = vi.hoisted(() => vi.fn());

vi.mock('#lib/server/indexers/IndexerManager.js', () => ({
	getIndexerManager: vi.fn(async () => ({ searchEnhanced: searchEnhancedMock }))
}));

vi.mock('#lib/server/downloads/GrabService.js', () => ({
	grabService: { grab: grabMock }
}));

vi.mock('#lib/server/services/AlternateTitleService.js', () => ({
	getMovieSearchTitles: vi.fn().mockResolvedValue([]),
	getSeriesSearchTitles: vi.fn().mockResolvedValue([])
}));

vi.mock('#lib/logging/index.js', () => ({
	createChildLogger: () => ({
		info: () => {},
		warn: () => {},
		error: () => {},
		debug: () => {}
	}),
	logger: {
		info: vi.fn(),
		warn: vi.fn(),
		error: vi.fn(),
		debug: vi.fn()
	}
}));

const { MonitoringSearchService } = await import('./MonitoringSearchService.js');

type Testable = {
	searchForUpgrades: (options: {
		cutoffUnmetOnly?: boolean;
		ignoreCooldown?: boolean;
		cooldownHours?: number;
	}) => Promise<{
		items: Array<{ skipped?: boolean; searched: boolean; grabbed: boolean; error?: string }>;
	}>;
	searchMissingMovieQualityBuckets: (
		signal?: AbortSignal,
		options?: { ignoreCooldown?: boolean; cooldownHours?: number }
	) => Promise<unknown[]>;
	searchMovieQualityBucketUpgrades: (
		movie: unknown,
		existingFiles: unknown[],
		effective: string[],
		options: { stampSearchTime: boolean; grabReason: string; languageGrabs: { left: number } }
	) => Promise<unknown[]>;
};

function insertMovie(overrides: Partial<typeof movies.$inferInsert> = {}) {
	const id = overrides.id ?? 'movie-1';
	testDb.db
		.insert(movies)
		.values({
			id,
			tmdbId: overrides.tmdbId ?? 100,
			title: 'Test Movie',
			path: 'Test Movie (2026)',
			monitored: true,
			hasFile: true,
			releaseDate: '2020-01-01',
			digitalReleaseDate: '2020-01-01',
			...overrides
		})
		.run();
	return id;
}

function insertMovieFile(movieId: string, id: string, resolution: string) {
	testDb.db
		.insert(movieFiles)
		.values({
			id,
			movieId,
			relativePath: `Test Movie (2026)/movie.${resolution}.mkv`,
			quality: { resolution }
		})
		.run();
}

describe('MonitoringSearchService multi-quality bucket search', () => {
	let service: Testable;

	beforeAll(() => {
		service = new MonitoringSearchService() as unknown as Testable;
	});
	afterAll(() => {
		destroyTestDb(testDb);
	});
	beforeEach(() => {
		testDb.sqlite.exec(
			'DELETE FROM acquisition_reservations; DELETE FROM acquisition_intents; DELETE FROM monitoring_history; DELETE FROM movie_files; DELETE FROM release_events; DELETE FROM movies; DELETE FROM root_folders;'
		);
		searchEnhancedMock.mockReset();
		grabMock.mockReset();
		grabMock.mockResolvedValue(createGrabResponse());
	});

	it('grabs a release for an unfilled bucket in multi-quality mode', async () => {
		const movieId = insertMovie({ desiredQualities: ['2160p', '1080p'] });
		insertMovieFile(movieId, 'file-4k', '2160p'); // 1080p bucket unfilled

		searchEnhancedMock.mockResolvedValue({
			releases: [
				createSearchRelease({
					title: 'Movie.1080p',
					totalScore: 200,
					parsed: { resolution: '1080p' }
				}),
				createSearchRelease({
					title: 'Movie.720p',
					totalScore: 300,
					parsed: { resolution: '720p' }
				})
			],
			rejections: []
		});

		const results = await service.searchMissingMovieQualityBuckets(undefined, {
			ignoreCooldown: true
		});

		expect(results).toHaveLength(1);
		expect(grabMock).toHaveBeenCalledTimes(1);
		// Must grab the 1080p release (desired unfilled bucket), never the 720p
		expect(grabMock.mock.calls[0][0].release.title).toBe('Movie.1080p');
	});

	it('does not grab when all desired buckets are already filled', async () => {
		const movieId = insertMovie({ desiredQualities: ['2160p', '1080p'] });
		insertMovieFile(movieId, 'file-4k', '2160p');
		insertMovieFile(movieId, 'file-1080', '1080p');

		searchEnhancedMock.mockResolvedValue({
			releases: [createSearchRelease({ parsed: { resolution: '1080p' } })],
			rejections: []
		});

		await service.searchMissingMovieQualityBuckets(undefined, { ignoreCooldown: true });

		expect(grabMock).not.toHaveBeenCalled();
	});

	it('ignores movies that are not in multi-quality mode', async () => {
		// Fewer than 2 effective buckets -> single-quality, not processed here
		insertMovie({ desiredQualities: ['2160p'] });
		insertMovieFile('movie-1', 'file-4k', '2160p');

		searchEnhancedMock.mockResolvedValue({
			releases: [createSearchRelease({ parsed: { resolution: '1080p' } })],
			rejections: []
		});

		await service.searchMissingMovieQualityBuckets(undefined, { ignoreCooldown: true });

		expect(searchEnhancedMock).not.toHaveBeenCalled();
		expect(grabMock).not.toHaveBeenCalled();
	});

	it('upgrades a filled bucket with a within-tier candidate and passes isUpgrade', async () => {
		const movieId = insertMovie({ desiredQualities: ['2160p', '1080p'] });
		insertMovieFile(movieId, 'file-4k', '2160p');

		searchEnhancedMock.mockResolvedValue({
			releases: [
				createSearchRelease({
					title: 'Movie.2160p.REMUX',
					totalScore: 500,
					parsed: { resolution: '2160p' }
				})
			],
			rejections: []
		});

		const rows = testDb.db.select().from(movies).where(eq(movies.id, movieId)).all();
		const movie = rows[0];
		const files = testDb.db.select().from(movieFiles).where(eq(movieFiles.movieId, movieId)).all();

		const results = await service.searchMovieQualityBucketUpgrades(
			movie,
			files,
			['2160p', '1080p'],
			{ stampSearchTime: true, grabReason: 'upgrade', languageGrabs: { left: 1 } }
		);

		expect(results).toHaveLength(1);
		expect(grabMock).toHaveBeenCalledTimes(1);
		expect(grabMock.mock.calls[0][0].options.isUpgrade).toBe(true);
		expect(grabMock.mock.calls[0][0].release.title).toBe('Movie.2160p.REMUX');
	});

	describe('movies the scheduled searches must leave alone', () => {
		function insertReadOnlyRoot(): string {
			testDb.db
				.insert(rootFolders)
				.values({
					id: 'rf-ro',
					name: 'Archive',
					path: '/archive',
					mediaType: 'movie',
					readOnly: true
				})
				.run();
			return 'rf-ro';
		}

		beforeEach(() => {
			searchEnhancedMock.mockResolvedValue({
				releases: [
					createSearchRelease({ title: 'Movie.2160p.REMUX', parsed: { resolution: '2160p' } }),
					createSearchRelease({ title: 'Movie.1080p', parsed: { resolution: '1080p' } })
				],
				rejections: []
			});
		});

		it('upgrade search searches a multi-quality movie that is not paused', async () => {
			const movieId = insertMovie({ desiredQualities: ['2160p', '1080p'] });
			insertMovieFile(movieId, 'file-4k', '2160p');

			await service.searchForUpgrades({ cutoffUnmetOnly: false, ignoreCooldown: true });

			expect(grabMock).toHaveBeenCalledTimes(1);
		});

		it('upgrade search skips a multi-quality movie whose auto-search is paused', async () => {
			const movieId = insertMovie({
				desiredQualities: ['2160p', '1080p'],
				autoSearchPaused: true
			});
			insertMovieFile(movieId, 'file-4k', '2160p');

			const results = await service.searchForUpgrades({
				cutoffUnmetOnly: false,
				ignoreCooldown: true
			});

			expect(searchEnhancedMock).not.toHaveBeenCalled();
			expect(grabMock).not.toHaveBeenCalled();
			expect(results.items).toEqual([expect.objectContaining({ searched: false, skipped: true })]);
		});

		it('upgrade search skips a multi-quality movie in a read-only folder', async () => {
			const movieId = insertMovie({
				desiredQualities: ['2160p', '1080p'],
				rootFolderId: insertReadOnlyRoot()
			});
			insertMovieFile(movieId, 'file-4k', '2160p');

			await service.searchForUpgrades({ cutoffUnmetOnly: false, ignoreCooldown: true });

			expect(searchEnhancedMock).not.toHaveBeenCalled();
			expect(grabMock).not.toHaveBeenCalled();
		});

		it('missing search does not fill a bucket of a movie that is not available yet', async () => {
			// No file at all, like a movie that is not out
			insertMovie({
				desiredQualities: ['2160p', '1080p'],
				hasFile: false,
				minimumAvailability: 'released',
				releaseDate: '2999-01-01',
				digitalReleaseDate: '2999-01-01'
			});

			await service.searchMissingMovieQualityBuckets(undefined, { ignoreCooldown: true });

			expect(searchEnhancedMock).not.toHaveBeenCalled();
			expect(grabMock).not.toHaveBeenCalled();
		});

		it('missing search goes by the release events of such a movie, where it has some', async () => {
			const movieId = insertMovie({ desiredQualities: ['2160p', '1080p'], hasFile: false });
			testDb.db
				.insert(releaseEvents)
				.values({
					mediaType: 'movie',
					mediaId: movieId,
					kind: 'digital',
					releaseDate: '2999-01-01',
					source: 'tmdb'
				})
				.run();

			await service.searchMissingMovieQualityBuckets(undefined, { ignoreCooldown: true });

			expect(searchEnhancedMock).not.toHaveBeenCalled();
			expect(grabMock).not.toHaveBeenCalled();
		});

		it('missing search does not fill a bucket of a movie in a read-only folder', async () => {
			const movieId = insertMovie({
				desiredQualities: ['2160p', '1080p'],
				rootFolderId: insertReadOnlyRoot()
			});
			insertMovieFile(movieId, 'file-4k', '2160p');

			await service.searchMissingMovieQualityBuckets(undefined, { ignoreCooldown: true });

			expect(searchEnhancedMock).not.toHaveBeenCalled();
			expect(grabMock).not.toHaveBeenCalled();
		});
	});

	describe('how often the upgrade search asks the indexers', () => {
		const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();
		const lastSearchOf = (id: string) =>
			testDb.db.select().from(movies).where(eq(movies.id, id)).get()?.lastSearchTime;

		function insertFilledMovie(overrides: Partial<typeof movies.$inferInsert> = {}) {
			const movieId = insertMovie({ desiredQualities: ['2160p', '1080p'], ...overrides });
			insertMovieFile(movieId, 'file-4k', '2160p');
			insertMovieFile(movieId, 'file-1080', '1080p');
			return movieId;
		}

		function insertUpgradeSearch(movieId: string, executedAt: string) {
			testDb.db
				.insert(monitoringHistory)
				.values({ movieId, taskType: 'cutoffUnmet', status: 'no_results', executedAt })
				.run();
		}

		beforeEach(() => {
			searchEnhancedMock.mockResolvedValue({ releases: [], rejections: [] });
		});

		it.each([true, false])(
			'waits for the cooldown when every bucket has a file (cutoffUnmetOnly: %s)',
			async (cutoffUnmetOnly) => {
				insertFilledMovie({ lastSearchTime: hoursAgo(2) });

				const { items } = await service.searchForUpgrades({ cutoffUnmetOnly, cooldownHours: 24 });

				expect(searchEnhancedMock).not.toHaveBeenCalled();
				expect(items).toEqual([expect.objectContaining({ searched: false, skipped: true })]);
			}
		);

		it('searches after the cooldown, remembers when, and reports the search', async () => {
			const before = hoursAgo(25);
			const movieId = insertFilledMovie({ lastSearchTime: before });

			const { items } = await service.searchForUpgrades({ cooldownHours: 24 });

			expect(searchEnhancedMock).toHaveBeenCalledTimes(1);
			expect(lastSearchOf(movieId)! > before).toBe(true);
			expect(items).toEqual([expect.objectContaining({ searched: true, grabbed: false })]);
		});

		it('still upgrades the filled bucket after the missing search looked for the empty one', async () => {
			const missingSearch = hoursAgo(2);
			const movieId = insertMovie({
				desiredQualities: ['2160p', '1080p'],
				lastSearchTime: missingSearch
			});
			insertMovieFile(movieId, 'file-1080', '1080p');

			await service.searchForUpgrades({ cooldownHours: 24 });

			expect(searchEnhancedMock).toHaveBeenCalledTimes(1);
			// Left alone, or the next missing search would wait for the upgrade search.
			expect(lastSearchOf(movieId)).toBe(missingSearch);
		});

		it('waits after its own last search while a bucket is empty', async () => {
			const movieId = insertMovie({ desiredQualities: ['2160p', '1080p'] });
			insertMovieFile(movieId, 'file-1080', '1080p');
			insertUpgradeSearch(movieId, hoursAgo(30));
			insertUpgradeSearch(movieId, hoursAgo(2));

			await service.searchForUpgrades({ cooldownHours: 24 });

			expect(searchEnhancedMock).not.toHaveBeenCalled();
		});

		it('ignores the cooldown when a person starts the search', async () => {
			insertFilledMovie({ lastSearchTime: hoursAgo(2) });

			await service.searchForUpgrades({ ignoreCooldown: true });

			expect(searchEnhancedMock).toHaveBeenCalledTimes(1);
		});

		it('does not search for a profile that allows no upgrades', async () => {
			testDb.db
				.insert(scoringProfiles)
				.values({ id: 'no-upgrades', name: 'No upgrades', upgradesAllowed: false })
				.onConflictDoNothing()
				.run();
			insertFilledMovie({ scoringProfileId: 'no-upgrades' });

			await service.searchForUpgrades({ cutoffUnmetOnly: true, ignoreCooldown: true });

			expect(searchEnhancedMock).not.toHaveBeenCalled();
		});

		it('reports a release that is no upgrade as no error', async () => {
			insertFilledMovie();
			searchEnhancedMock.mockResolvedValue({
				releases: [createSearchRelease({ parsed: { resolution: '1080p' } })],
				rejections: []
			});
			grabMock.mockResolvedValue({
				success: false,
				decision: { accepted: false, reason: 'Not an upgrade', rejectionType: 'not_upgrade' }
			});

			const { items } = await service.searchForUpgrades({});

			expect(items).toEqual([
				expect.objectContaining({ grabbed: false, notGrabbedReason: 'Not an upgrade' })
			]);
			expect(items[0].error).toBeUndefined();
		});
	});
});
