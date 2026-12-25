import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestDb, clearTestDb, type TestDatabase } from '../../../test/db-helper.js';
import { listPlayableSidecarSubtitles, resolvePlaybackOwner } from './sidecar-subtitles.js';

const testDb: TestDatabase = createTestDb();

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	}
}));

describe('playback sidecar subtitles', () => {
	beforeEach(() => clearTestDb(testDb));

	it('resolves a movie file to its movie owner and lists only playable subtitle formats', async () => {
		const db = testDb.db;
		await db.run(
			"INSERT INTO movies (id, tmdb_id, title, path) VALUES ('m1', 11, 'Movie', '/movies/m1')"
		);
		await db.run(
			"INSERT INTO movie_files (id, movie_id, relative_path) VALUES ('mf1', 'm1', 'movie.mkv')"
		);
		await db.run(
			`INSERT INTO subtitles (id, movie_id, relative_path, language, format, is_forced, is_hearing_impaired) VALUES
				('sub-srt', 'm1', 'movie.en.srt', 'en', 'srt', 0, 0),
				('sub-vtt', 'm1', 'movie.es.vtt', 'es', 'vtt', 1, 0),
				('sub-ass', 'm1', 'movie.fr.ass', 'fr', 'ass', 0, 1)`
		);

		expect(await resolvePlaybackOwner('movie', 'mf1')).toEqual({ movieId: 'm1' });
		expect(await resolvePlaybackOwner('movie', 'missing')).toBeNull();

		const subtitles = await listPlayableSidecarSubtitles('movie', 'mf1');
		expect(subtitles).toEqual([
			{
				id: 'sub-srt',
				language: 'en',
				forced: false,
				hearingImpaired: false,
				url: '/api/playback/subtitles/sub-srt'
			},
			{
				id: 'sub-vtt',
				language: 'es',
				forced: true,
				hearingImpaired: false,
				url: '/api/playback/subtitles/sub-vtt'
			}
		]);
	});

	it('covers every episode id of a multi-episode file', async () => {
		const db = testDb.db;
		await db.run(
			"INSERT INTO series (id, tmdb_id, title, path) VALUES ('s1', 21, 'Show', '/tv/s1')"
		);
		await db.run(
			`INSERT INTO episodes (id, series_id, season_number, episode_number) VALUES
				('e1', 's1', 1, 1),
				('e2', 's1', 1, 2)`
		);
		await db.run(
			"INSERT INTO episode_files (id, series_id, season_number, relative_path, episode_ids) VALUES ('ef1', 's1', 1, 's01e01-e02.mkv', '[\"e1\",\"e2\"]')"
		);
		await db.run(
			`INSERT INTO subtitles (id, episode_id, relative_path, language, format) VALUES
				('sub-e1', 'e1', 'e1.en.srt', 'en', 'srt'),
				('sub-e2', 'e2', 'e2.en.srt', 'en', 'srt')`
		);

		expect(await resolvePlaybackOwner('episode', 'ef1')).toEqual({ episodeId: 'e1' });
		const subtitles = await listPlayableSidecarSubtitles('episode', 'ef1');
		expect(subtitles.map((sub) => sub.id).sort()).toEqual(['sub-e1', 'sub-e2']);
	});

	it('returns nothing for unknown files', async () => {
		expect(await resolvePlaybackOwner('episode', 'missing')).toBeNull();
		expect(await listPlayableSidecarSubtitles('movie', 'missing')).toEqual([]);
		expect(await listPlayableSidecarSubtitles('episode', 'missing')).toEqual([]);
	});
});
