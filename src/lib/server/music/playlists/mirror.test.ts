import { describe, expect, it, beforeAll, beforeEach, afterAll, vi } from 'vitest';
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

const { mirrorPlaylist } = await import('./mirror.js');
const { listPlaylists, getPlaylist } = await import('../playlists.js');

const USER = 'mirror-user';

function addTrack(id: string, albumId: string, title: string, position: number): void {
	testDb.db
		.insert(schema.tracks)
		.values({
			id,
			albumId,
			title,
			position,
			trackNumber: position,
			duration: 200,
			hasFile: true
		})
		.run();
}

beforeAll(() => {
	clearTestDb(testDb);
	const now = new Date().toISOString();
	testDb.db
		.insert(schema.user)
		.values({ id: USER, name: USER, email: 'mirror@example.test', createdAt: now, updatedAt: now })
		.run();
	testDb.db.insert(schema.artists).values({ id: 'artist-1', name: 'Artist' }).run();
	for (const albumId of ['album-a', 'album-b']) {
		testDb.db
			.insert(schema.mediaItems)
			.values({ id: `mi-${albumId}`, kind: 'album', title: albumId })
			.run();
		testDb.db
			.insert(schema.albums)
			.values({
				id: albumId,
				mediaItemId: `mi-${albumId}`,
				artistId: 'artist-1',
				title: albumId,
				hasFile: true
			})
			.run();
	}
	addTrack('a1', 'album-a', 'Harder Better', 1);
	addTrack('a2', 'album-a', 'Around the World', 2);
	addTrack('b1', 'album-b', 'Intro', 1);
	addTrack('b2', 'album-b', 'Intro', 2);
});

beforeEach(() => {
	testDb.db.delete(schema.musicPlaylistItems).run();
	testDb.db.delete(schema.musicPlaylists).run();
});

afterAll(() => destroyTestDb(testDb));

describe('mirrorPlaylist', () => {
	it('keeps source order, matches decorated titles and reports every miss', () => {
		const albums: Record<string, string> = { 'album-a-key': 'album-a', 'album-b-key': 'album-b' };
		const result = mirrorPlaylist({
			userId: USER,
			name: 'Daily Mix 1',
			description: 'Imported from Spotify',
			entries: [
				{ title: 'Harder Better', artist: 'Artist', releaseGroupMbid: 'album-a-key' },
				{ title: 'Never Matched', artist: 'Artist', releaseGroupMbid: null },
				{ title: 'Ghost', artist: 'Artist', releaseGroupMbid: 'missing-key' },
				{
					title: 'Around the World (Remastered 2007)',
					artist: 'Artist',
					releaseGroupMbid: 'album-a-key'
				},
				{ title: 'Intro', artist: 'Artist', releaseGroupMbid: 'album-b-key' },
				{ title: 'Harder Better', artist: 'Artist', releaseGroupMbid: 'album-a-key' }
			],
			albumIdFor: (key) => albums[key] ?? null
		});
		expect(result.playlistId).toBeTruthy();
		expect(result.name).toBe('Daily Mix 1');
		expect(result.added).toBe(2);
		expect(result.total).toBe(6);
		expect(result.missed).toEqual([
			{ title: 'Never Matched', artist: 'Artist', reason: 'unmatched' },
			{ title: 'Ghost', artist: 'Artist', reason: 'missing-album' },
			{ title: 'Intro', artist: 'Artist', reason: 'ambiguous' }
		]);
		const playlist = getPlaylist(USER, result.playlistId!);
		expect(playlist.items.map((item) => item.id)).toEqual(['a1', 'a2']);
		expect(playlist.description).toBe('Imported from Spotify');
		expect(playlist.visibility).toBe('private');
	});

	it('creates no playlist when nothing maps to a library track', () => {
		const result = mirrorPlaylist({
			userId: USER,
			name: 'Empty',
			description: null,
			entries: [{ title: 'Ghost', artist: null, releaseGroupMbid: null }],
			albumIdFor: () => null
		});
		expect(result.playlistId).toBeNull();
		expect(result.added).toBe(0);
		expect(result.missed).toEqual([{ title: 'Ghost', artist: null, reason: 'unmatched' }]);
		expect(listPlaylists(USER)).toHaveLength(0);
	});
});
