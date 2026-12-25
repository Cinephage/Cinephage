/**
 * searchForUpgrades({ movieIds }) is what a quality profile change calls for
 * the edited movie(s). It must not touch the rest of the library.
 *
 * Uses a real in-memory DB and mocks only the external collaborators.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestDb, destroyTestDb, type TestDatabase } from '../../../../test/db-helper.js';
import { movies, movieFiles } from '#lib/server/db/schema.js';

const testDb: TestDatabase = createTestDb();

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	}
}));

const searchEnhancedMock = vi.hoisted(() => vi.fn());

vi.mock('#lib/server/indexers/IndexerManager.js', () => ({
	getIndexerManager: vi.fn(async () => ({ searchEnhanced: searchEnhancedMock }))
}));

vi.mock('#lib/server/services/AlternateTitleService.js', () => ({
	getMovieSearchTitles: vi.fn().mockResolvedValue([]),
	getSeriesSearchTitles: vi.fn().mockResolvedValue([])
}));

const { MonitoringSearchService } = await import('./MonitoringSearchService.js');

function seedMovieWithFile(id: string, tmdbId: number, monitored = true) {
	testDb.db
		.insert(movies)
		.values({ id, tmdbId, title: id, path: id, monitored, hasFile: true })
		.run();
	testDb.db
		.insert(movieFiles)
		.values({
			id: `file-${id}`,
			movieId: id,
			relativePath: `${id}.720p.WEB-DL.x264-GRP.mkv`,
			quality: { resolution: '720p' }
		})
		.run();
}

function searchedTitles(): string[] {
	return searchEnhancedMock.mock.calls.map(([criteria]) => criteria.query).sort();
}

describe('MonitoringSearchService - upgrade search for selected movies', () => {
	const service = new MonitoringSearchService();

	afterAll(() => destroyTestDb(testDb));

	beforeEach(() => {
		testDb.sqlite.exec('DELETE FROM movie_files; DELETE FROM movies;');
		searchEnhancedMock.mockReset().mockResolvedValue({ releases: [], rejections: [] });
		seedMovieWithFile('movie-a', 1);
		seedMovieWithFile('movie-b', 2);
		seedMovieWithFile('movie-c', 3, false);
	});

	it('searches only the movies it was given', async () => {
		await service.searchForUpgrades({
			movieIds: ['movie-a'],
			cutoffUnmetOnly: false,
			ignoreCooldown: true
		});

		expect(searchedTitles()).toEqual(['movie-a']);
	});

	it('leaves a given movie alone when it is not monitored', async () => {
		await service.searchForUpgrades({
			movieIds: ['movie-c'],
			cutoffUnmetOnly: false,
			ignoreCooldown: true
		});

		expect(searchedTitles()).toEqual([]);
	});

	it('still searches every monitored movie when no ids are given', async () => {
		await service.searchForUpgrades({ cutoffUnmetOnly: false, ignoreCooldown: true });

		expect(searchedTitles()).toEqual(['movie-a', 'movie-b']);
	});
});
