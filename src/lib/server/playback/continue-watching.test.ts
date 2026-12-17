import { afterAll, describe, it, expect, beforeEach, vi } from 'vitest';
import {
	createTestDb,
	destroyTestDb,
	clearTestDb,
	type TestDatabase
} from '../../../test/db-helper.js';
import {
	episodeFiles,
	episodes,
	movieFiles,
	movies,
	playbackProgress,
	rootFolders,
	series,
	user
} from '#lib/server/db/schema.js';
import { listContinueWatching } from './continue-watching.js';

const testDb: TestDatabase = createTestDb();

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	}
}));

const USER_ID = 'user-cw-1';

beforeEach(async () => {
	clearTestDb(testDb);
	await testDb.db.delete(playbackProgress);
	await testDb.db.delete(user);
	await testDb.db.insert(user).values({
		id: USER_ID,
		email: 'cw@example.com',
		username: 'cw',
		createdAt: new Date().toISOString(),
		updatedAt: new Date().toISOString()
	});
	await testDb.db.insert(rootFolders).values({
		id: 'rf-cw',
		name: 'Library',
		path: '/media',
		mediaType: 'movie'
	});
	await testDb.db.insert(movies).values({
		id: 'movie-cw',
		tmdbId: 701,
		title: 'Continue Movie',
		posterPath: '/poster.jpg',
		backdropPath: '/backdrop.jpg',
		path: '',
		rootFolderId: 'rf-cw'
	});
	await testDb.db.insert(movieFiles).values([
		{
			id: 'mf-cw',
			movieId: 'movie-cw',
			relativePath: 'Continue.mkv',
			size: 100
		},
		{
			id: 'mf-cw-done',
			movieId: 'movie-cw',
			relativePath: 'Finished.mkv',
			size: 100
		}
	]);
	await testDb.db.insert(series).values({
		id: 'series-cw',
		tmdbId: 702,
		title: 'Continue Show',
		posterPath: '/series-poster.jpg',
		backdropPath: '/series-backdrop.jpg',
		path: '',
		rootFolderId: 'rf-cw'
	});
	await testDb.db.insert(episodes).values({
		id: 'ep-cw-1',
		seriesId: 'series-cw',
		seasonNumber: 2,
		episodeNumber: 5,
		title: 'Episode Five'
	});
	await testDb.db.insert(episodeFiles).values({
		id: 'ef-cw',
		seriesId: 'series-cw',
		seasonNumber: 2,
		episodeIds: ['ep-cw-1'],
		relativePath: 'S02E05.mkv',
		size: 100
	});
});

afterAll(() => destroyTestDb(testDb));

describe('listContinueWatching', () => {
	it('enriches unfinished movie and episode rows, newest first, and skips completed/unknown files', async () => {
		await testDb.db.insert(playbackProgress).values([
			{
				userId: USER_ID,
				kind: 'movie',
				fileId: 'mf-cw',
				positionMs: 120_000,
				durationMs: 3_600_000,
				completed: false,
				createdAt: '2026-01-01T00:00:00.000Z',
				updatedAt: '2026-01-01T00:00:00.000Z'
			},
			{
				userId: USER_ID,
				kind: 'episode',
				fileId: 'ef-cw',
				positionMs: 60_000,
				durationMs: 2_700_000,
				completed: false,
				createdAt: '2026-01-01T00:00:00.000Z',
				updatedAt: '2026-01-02T00:00:00.000Z'
			},
			{
				userId: USER_ID,
				kind: 'movie',
				fileId: 'mf-cw-done',
				positionMs: 100_000,
				durationMs: 3_600_000,
				completed: true,
				createdAt: '2026-01-01T00:00:00.000Z',
				updatedAt: '2026-01-03T00:00:00.000Z'
			}
		]);

		const items = await listContinueWatching(USER_ID);
		expect(items).toHaveLength(2);
		expect(items[0]).toMatchObject({
			kind: 'episode',
			fileId: 'ef-cw',
			title: 'Continue Show',
			seriesId: 'series-cw',
			seasonNumber: 2,
			episodeNumber: 5,
			episodeTitle: 'Episode Five',
			posterPath: '/series-poster.jpg',
			backdropPath: '/series-backdrop.jpg',
			positionSec: 60,
			durationSec: 2700
		});
		expect(items[1]).toMatchObject({
			kind: 'movie',
			fileId: 'mf-cw',
			title: 'Continue Movie',
			posterPath: '/poster.jpg',
			backdropPath: '/backdrop.jpg',
			positionSec: 120,
			durationSec: 3600,
			seriesId: null
		});
	});

	it('skips rows whose library file no longer resolves', async () => {
		await testDb.db.insert(playbackProgress).values({
			userId: USER_ID,
			kind: 'movie',
			fileId: 'missing-file',
			positionMs: 5_000,
			durationMs: 100_000,
			completed: false,
			createdAt: '2026-01-01T00:00:00.000Z',
			updatedAt: '2026-01-01T00:00:00.000Z'
		});
		expect(await listContinueWatching(USER_ID)).toEqual([]);
	});
});
