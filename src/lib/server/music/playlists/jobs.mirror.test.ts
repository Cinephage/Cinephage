import { describe, expect, it, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import * as schema from '#lib/server/db/schema.js';
import {
	clearTestDb,
	createTestDb,
	destroyTestDb,
	type TestDatabase
} from '../../../../test/db-helper.js';

const testDb: TestDatabase = createTestDb();

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	},
	get sqlite() {
		return testDb.sqlite;
	}
}));

const { getPlaylistJob, mirrorPlaylistJob } = await import('./jobs.js');
const { listPlaylists } = await import('../playlists.js');

const USER = 'jobs-user';
const JOB = 'job-mirror-1';

function seedLibrary(): void {
	const now = new Date().toISOString();
	testDb.db
		.insert(schema.user)
		.values({ id: USER, name: USER, email: 'jobs@example.test', createdAt: now, updatedAt: now })
		.run();
	testDb.db.insert(schema.artists).values({ id: 'artist-1', name: 'Artist' }).run();
	testDb.db.insert(schema.mediaItems).values({ id: 'mi-a', kind: 'album', title: 'Album A' }).run();
	testDb.db
		.insert(schema.albums)
		.values({
			id: 'album-a',
			mediaItemId: 'mi-a',
			artistId: 'artist-1',
			title: 'Album A',
			hasFile: true
		})
		.run();
	testDb.db
		.insert(schema.tracks)
		.values({
			id: 'a1',
			albumId: 'album-a',
			title: 'Harder Better',
			position: 1,
			trackNumber: 1,
			duration: 200,
			hasFile: true
		})
		.run();
}

function seedDoneJob(id: string = JOB, phase: 'done' | 'ready' = 'done'): void {
	const now = new Date().toISOString();
	testDb.db
		.insert(schema.musicImportJobs)
		.values({
			id,
			url: 'https://open.spotify.com/playlist/abc',
			recipe: {
				scope: 'album',
				rowIds: ['album-a'],
				libraryId: null,
				rootFolderId: null,
				qualityProfileId: null,
				monitored: true,
				searchAfterAdd: false
			},
			phase,
			progress: { done: 1, total: 1 },
			summary: { added: 1, existing: 0, failed: 0 },
			meta: {
				trackTotal: 2,
				resolvedTracks: 1,
				unmatched: [{ title: 'Never Matched', artist: 'Artist', reason: 'no-match' }],
				truncated: false,
				playlist: {
					provider: 'spotify',
					id: 'abc',
					url: 'https://open.spotify.com/playlist/abc',
					title: 'Daily Mix 1',
					description: null,
					owner: 'Spotify',
					coverUrl: null,
					trackCount: 2
				},
				entries: [
					{ title: 'Harder Better', artist: 'Artist', releaseGroupMbid: 'album-a' },
					{ title: 'Never Matched', artist: 'Artist', releaseGroupMbid: null }
				]
			},
			result: [
				{
					mbid: 'album-a',
					title: 'Album A',
					artist: 'Artist',
					status: 'added',
					error: null,
					artistMbid: null,
					year: 2001,
					primaryType: 'Album',
					albumId: 'album-a',
					inLibrary: true,
					tracks: [{ title: 'Harder Better', artist: 'Artist' }]
				}
			],
			error: null,
			createdAt: now,
			updatedAt: now
		})
		.run();
}

beforeAll(() => {
	clearTestDb(testDb);
	testDb.sqlite.exec('DELETE FROM "user"');
	seedLibrary();
});

beforeEach(() => {
	testDb.db.delete(schema.musicImportJobs).run();
	testDb.db.delete(schema.musicPlaylistItems).run();
	testDb.db.delete(schema.musicPlaylists).run();
	seedDoneJob();
});

afterAll(() => destroyTestDb(testDb));

describe('mirrorPlaylistJob', () => {
	it('restores entries and the source playlist after a restart, then saves the playlist once', async () => {
		const job = getPlaylistJob(JOB);
		expect(job).not.toBeNull();
		expect(job?.playlist?.title).toBe('Daily Mix 1');
		expect(job?.entries).toHaveLength(2);
		expect(job?.mirror).toBeNull();

		const first = await mirrorPlaylistJob(JOB, USER);
		expect(first.name).toBe('Daily Mix 1');
		expect(first.added).toBe(1);
		expect(first.total).toBe(2);
		expect(first.missed).toEqual([
			{ title: 'Never Matched', artist: 'Artist', reason: 'unmatched' }
		]);
		expect(first.playlistId).toBeTruthy();

		const playlists = listPlaylists(USER);
		expect(playlists).toHaveLength(1);
		expect(playlists[0]).toMatchObject({ name: 'Daily Mix 1', trackCount: 1 });

		const saved = testDb.db
			.select()
			.from(schema.musicImportJobs)
			.where(eq(schema.musicImportJobs.id, JOB))
			.get();
		expect(saved?.meta?.entries).toHaveLength(2);
		expect(saved?.meta?.mirror?.playlistId).toBe(first.playlistId);

		const second = await mirrorPlaylistJob(JOB, USER);
		expect(second.playlistId).toBe(first.playlistId);
		expect(listPlaylists(USER)).toHaveLength(1);
	});

	it('refuses a job that is not finished', async () => {
		// A distinct job id, so the job is loaded from the database (a live
		// in-memory job would keep the phase it was started with).
		seedDoneJob('job-ready-1', 'ready');
		await expect(mirrorPlaylistJob('job-ready-1', USER)).rejects.toThrow(
			/not ready to save as a playlist/
		);
	});
});
