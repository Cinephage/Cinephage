import { describe, it, expect, afterAll, vi } from 'vitest';
import { join } from 'node:path';
import * as schema from '#lib/server/db/schema.js';
import { createTestDb, destroyTestDb, type TestDatabase } from '../../../test/db-helper.js';

const testDb: TestDatabase = createTestDb();

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	},
	get sqlite() {
		return testDb.sqlite;
	}
}));

const { releaseMovieFiles, releaseEpisodeFiles } = await import('./release-files.js');

afterAll(() => destroyTestDb(testDb));

describe('unmatching video files', () => {
	it('lists each file as released, with its title as the candidate', () => {
		testDb.db
			.insert(schema.rootFolders)
			.values([
				{ id: 'rf-movies', name: 'Movies', path: '/movies', mediaType: 'movie' },
				{ id: 'rf-tv', name: 'TV', path: '/tv', mediaType: 'tv' }
			])
			.run();
		testDb.db
			.insert(schema.movies)
			.values({ id: 'm1', tmdbId: 10, title: 'Film', path: 'Film', rootFolderId: 'rf-movies' })
			.run();
		testDb.db
			.insert(schema.movieFiles)
			.values({ id: 'mf1', movieId: 'm1', relativePath: 'Film.mkv', size: 5 })
			.run();
		testDb.db
			.insert(schema.series)
			.values({ id: 's1', tmdbId: 20, title: 'Show', path: 'Show', rootFolderId: 'rf-tv' })
			.run();
		testDb.db
			.insert(schema.episodes)
			.values({ id: 'e4', seriesId: 's1', tmdbId: 24, seasonNumber: 1, episodeNumber: 4 })
			.run();

		releaseMovieFiles('m1');
		releaseEpisodeFiles('s1', [
			{ relativePath: 'S01E04.mkv', size: 6, seasonNumber: 1, episodeIds: ['e4'] }
		]);

		const rows = testDb.db.select().from(schema.unmatchedFiles).all();
		expect(rows).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					path: join('/movies', 'Film', 'Film.mkv'),
					mediaType: 'movie',
					reason: 'released'
				}),
				expect.objectContaining({
					path: join('/tv', 'Show', 'S01E04.mkv'),
					mediaType: 'tv',
					reason: 'released',
					parsedSeason: 1,
					parsedEpisode: 4
				})
			])
		);
		expect(rows[0].suggestedMatches).toHaveLength(1);
	});
});
