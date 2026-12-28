import { afterAll, describe, it, expect, beforeEach, vi } from 'vitest';
import {
	createTestDb,
	destroyTestDb,
	clearTestDb,
	type TestDatabase
} from '../../../test/db-helper.js';
import {
	episodeFiles,
	movieFiles,
	movies,
	playbackProgress,
	rootFolders,
	series,
	user
} from '#lib/server/db/schema.js';
import {
	clearPlaybackProgress,
	getPlaybackProgress,
	playbackFileExists,
	savePlaybackProgress
} from './progress.js';

const testDb: TestDatabase = createTestDb();

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	}
}));

const USER_ID = 'user-progress-1';
const MOVIE_FILE_ID = 'mf-progress-1';
const EPISODE_FILE_ID = 'ef-progress-1';

beforeEach(async () => {
	clearTestDb(testDb);
	await testDb.db.delete(playbackProgress);
	await testDb.db.delete(user);
	await testDb.db.insert(user).values({
		id: USER_ID,
		email: 'progress@example.com',
		username: 'progress',
		createdAt: new Date().toISOString(),
		updatedAt: new Date().toISOString()
	});
	await testDb.db.insert(rootFolders).values({
		id: 'rf-progress',
		name: 'Movies',
		path: '/media',
		mediaType: 'movie'
	});
	await testDb.db.insert(movies).values({
		id: 'movie-progress',
		tmdbId: 501,
		title: 'Progress Movie',
		path: '',
		rootFolderId: 'rf-progress'
	});
	await testDb.db.insert(movieFiles).values({
		id: MOVIE_FILE_ID,
		movieId: 'movie-progress',
		relativePath: 'Progress.mkv',
		size: 100
	});
	await testDb.db.insert(series).values({
		id: 'series-progress',
		tmdbId: 502,
		title: 'Progress Show',
		path: '',
		rootFolderId: 'rf-progress'
	});
	await testDb.db.insert(episodeFiles).values({
		id: EPISODE_FILE_ID,
		seriesId: 'series-progress',
		seasonNumber: 1,
		relativePath: 'S01E01.mkv',
		size: 100
	});
});

describe('playback progress store', () => {
	it('returns null before any report and after a report rounds to seconds', async () => {
		expect(await getPlaybackProgress(USER_ID, 'movie', MOVIE_FILE_ID)).toBeNull();
		await savePlaybackProgress(USER_ID, {
			kind: 'movie',
			fileId: MOVIE_FILE_ID,
			positionSec: 123.4567,
			durationSec: 3600
		});
		const stored = await getPlaybackProgress(USER_ID, 'movie', MOVIE_FILE_ID);
		expect(stored).toMatchObject({
			kind: 'movie',
			fileId: MOVIE_FILE_ID,
			positionSec: 123.457,
			durationSec: 3600,
			completed: false
		});
	});

	it('marks a watch completed at 95% and keeps it separate per user and kind', async () => {
		await savePlaybackProgress(USER_ID, {
			kind: 'movie',
			fileId: MOVIE_FILE_ID,
			positionSec: 3420,
			durationSec: 3600
		});
		expect((await getPlaybackProgress(USER_ID, 'movie', MOVIE_FILE_ID))?.completed).toBe(true);
		expect(await getPlaybackProgress('someone-else', 'movie', MOVIE_FILE_ID)).toBeNull();
		expect(await getPlaybackProgress(USER_ID, 'episode', MOVIE_FILE_ID)).toBeNull();

		await savePlaybackProgress(USER_ID, {
			kind: 'episode',
			fileId: EPISODE_FILE_ID,
			positionSec: 30,
			durationSec: 2700
		});
		expect((await getPlaybackProgress(USER_ID, 'episode', EPISODE_FILE_ID))?.positionSec).toBe(30);
	});

	it('keeps the newer sequence when two reports for one session race', async () => {
		const newer = savePlaybackProgress(USER_ID, {
			kind: 'movie',
			fileId: MOVIE_FILE_ID,
			positionSec: 700,
			durationSec: 3600,
			clientSessionId: 'client-race',
			seq: 7
		});
		const older = savePlaybackProgress(USER_ID, {
			kind: 'movie',
			fileId: MOVIE_FILE_ID,
			positionSec: 600,
			durationSec: 3600,
			clientSessionId: 'client-race',
			seq: 6
		});
		await Promise.all([newer, older]);
		const stored = await getPlaybackProgress(USER_ID, 'movie', MOVIE_FILE_ID);
		expect(stored?.positionSec).toBe(700);
	});

	it('drops a stale sequence from the same playback session but accepts a new one', async () => {
		await savePlaybackProgress(USER_ID, {
			kind: 'movie',
			fileId: MOVIE_FILE_ID,
			positionSec: 100,
			durationSec: 3600,
			clientSessionId: 'client-a',
			seq: 5
		});
		const late = await savePlaybackProgress(USER_ID, {
			kind: 'movie',
			fileId: MOVIE_FILE_ID,
			positionSec: 50,
			durationSec: 3600,
			clientSessionId: 'client-a',
			seq: 4
		});
		expect(late.stale).toBe(true);
		expect(late.progress.positionSec).toBe(100);

		const forward = await savePlaybackProgress(USER_ID, {
			kind: 'movie',
			fileId: MOVIE_FILE_ID,
			positionSec: 150,
			durationSec: 3600,
			clientSessionId: 'client-a',
			seq: 6
		});
		expect(forward.stale).toBe(false);
		expect(forward.progress.positionSec).toBe(150);

		// Another device starts its own sequence from 0 and wins.
		const otherDevice = await savePlaybackProgress(USER_ID, {
			kind: 'movie',
			fileId: MOVIE_FILE_ID,
			positionSec: 20,
			durationSec: 3600,
			clientSessionId: 'client-b',
			seq: 1
		});
		expect(otherDevice.stale).toBe(false);
		expect(otherDevice.progress.positionSec).toBe(20);
	});

	it('knows which library file ids exist', async () => {
		expect(await playbackFileExists('movie', MOVIE_FILE_ID)).toBe(true);
		expect(await playbackFileExists('episode', EPISODE_FILE_ID)).toBe(true);
		expect(await playbackFileExists('movie', EPISODE_FILE_ID)).toBe(false);
		expect(await playbackFileExists('episode', 'nope')).toBe(false);
	});

	it('clears only the requested user, kind and file', async () => {
		await testDb.db.insert(user).values({
			id: 'someone-else',
			email: 'other@example.com',
			username: 'other',
			createdAt: new Date().toISOString(),
			updatedAt: new Date().toISOString()
		});
		await savePlaybackProgress(USER_ID, {
			kind: 'movie',
			fileId: MOVIE_FILE_ID,
			positionSec: 300,
			durationSec: 3600
		});
		await savePlaybackProgress('someone-else', {
			kind: 'movie',
			fileId: MOVIE_FILE_ID,
			positionSec: 300,
			durationSec: 3600
		});
		await clearPlaybackProgress(USER_ID, 'movie', MOVIE_FILE_ID);
		expect(await getPlaybackProgress(USER_ID, 'movie', MOVIE_FILE_ID)).toBeNull();
		expect(await getPlaybackProgress('someone-else', 'movie', MOVIE_FILE_ID)).not.toBeNull();
	});
});

afterAll(() => destroyTestDb(testDb));
