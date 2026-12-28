import { describe, it, expect, beforeEach, beforeAll, afterAll, vi } from 'vitest';
import * as schema from '#lib/server/db/schema.js';
import {
	createTestDb,
	destroyTestDb,
	clearTestDb,
	type TestDatabase
} from '../../../test/db-helper.js';

const testDb: TestDatabase = createTestDb();

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	},
	get sqlite() {
		return testDb.sqlite;
	}
}));

const {
	addPlaylistItems,
	createPlaylist,
	deletePlaylist,
	getPlaylist,
	getPlaylistCards,
	listPlaylists,
	removePlaylistItem,
	reorderPlaylistItems,
	updatePlaylist
} = await import('./playlists.js');

const USER = 'user-a';
const OTHER = 'user-b';

function seedFixture(): void {
	const now = new Date().toISOString();
	for (const id of [USER, OTHER]) {
		testDb.db
			.insert(schema.user)
			.values({ id, name: id, email: `${id}@example.test`, createdAt: now, updatedAt: now })
			.run();
	}
	testDb.db.insert(schema.artists).values({ id: 'artist-1', name: 'Artist' }).run();
	for (const [id, duration] of [
		['t1', 110],
		['t2', 120],
		['t3', 130],
		['t4', 140]
	] as const) {
		testDb.db
			.insert(schema.mediaItems)
			.values({ id: `mi-${id}`, kind: 'album', title: `album-${id}` })
			.run();
		testDb.db
			.insert(schema.albums)
			.values({
				id: `album-${id}`,
				mediaItemId: `mi-${id}`,
				artistId: 'artist-1',
				title: `album-${id}`,
				hasFile: true
			})
			.run();
		testDb.db
			.insert(schema.tracks)
			.values({ id, albumId: `album-${id}`, title: `track-${id}`, duration, hasFile: true })
			.run();
	}
}

beforeAll(() => {
	clearTestDb(testDb);
	testDb.sqlite.exec('DELETE FROM "user"');
	seedFixture();
});

beforeEach(() => {
	testDb.sqlite.exec('DELETE FROM music_playlist_items');
	testDb.sqlite.exec('DELETE FROM music_playlists');
});

afterAll(() => destroyTestDb(testDb));

describe('music playlists service', () => {
	it('creates a playlist with ordered, deduped, valid tracks only', () => {
		const playlist = createPlaylist(USER, {
			name: '  Road trip  ',
			description: ' windows down ',
			trackIds: ['t2', 't1', 't2', 'missing', 't3']
		});
		expect(playlist.name).toBe('Road trip');
		expect(playlist.description).toBe('windows down');
		expect(playlist.items.map((item) => item.id)).toEqual(['t2', 't1', 't3']);
		expect(playlist.items.map((item) => item.position)).toEqual([0, 1, 2]);
		expect(playlist.items[0].artistName).toBe('Artist');
		expect(playlist.coverUrl).toBe('/api/music/albums/album-t2/cover');
		expect(playlist.duration).toBe(120 + 110 + 130);
	});

	it('keeps playlists private to their owner', () => {
		const playlist = createPlaylist(USER, { name: 'Mine', trackIds: ['t1'] });
		expect(listPlaylists(USER).map((row) => row.id)).toEqual([playlist.id]);
		expect(listPlaylists(OTHER)).toEqual([]);
		expect(() => getPlaylist(OTHER, playlist.id)).toThrow(/not found/i);
		expect(() => updatePlaylist(OTHER, playlist.id, { name: 'Stolen' })).toThrow(/not found/i);
		expect(() => deletePlaylist(OTHER, playlist.id)).toThrow(/not found/i);
	});

	it('adds, reorders and removes items', () => {
		const playlist = createPlaylist(USER, { name: 'Mix', trackIds: ['t1', 't2'] });
		const added = addPlaylistItems(USER, playlist.id, ['t2', 't3', 't4', 'nope']);
		expect(added.items.map((item) => item.id)).toEqual(['t1', 't2', 't3', 't4']);

		const reordered = reorderPlaylistItems(USER, playlist.id, ['t4', 't1', 'unknown']);
		expect(reordered.items.map((item) => item.id)).toEqual(['t4', 't1', 't2', 't3']);
		expect(reordered.items.map((item) => item.position)).toEqual([0, 1, 2, 3]);

		const removedByPosition = removePlaylistItem(USER, playlist.id, { position: 1 });
		expect(removedByPosition.items.map((item) => item.id)).toEqual(['t4', 't2', 't3']);

		const removedByTrack = removePlaylistItem(USER, playlist.id, { trackId: 't3' });
		expect(removedByTrack.items.map((item) => item.id)).toEqual(['t4', 't2']);
		expect(removedByTrack.items.map((item) => item.position)).toEqual([0, 1]);
	});

	it('rejects bad input with validation errors', () => {
		expect(() => createPlaylist(USER, { name: '   ' })).toThrow(/name is required/i);
		const playlist = createPlaylist(USER, { name: 'Ok', trackIds: ['t1'] });
		expect(() => removePlaylistItem(USER, playlist.id, { position: 9 })).toThrow(/position/i);
		expect(() => removePlaylistItem(USER, playlist.id, { trackId: 't4' })).toThrow(
			/not in this playlist/i
		);
		expect(() => removePlaylistItem(USER, playlist.id, {})).toThrow(/position or trackId/i);
	});

	it('creates a smart playlist whose items follow its rule', () => {
		const titled = createPlaylist(USER, {
			name: 'Titled',
			rule: {
				conditions: [{ field: 'title', op: 'contains', value: 'track-t' }],
				sort: 'title',
				limit: 10
			}
		});
		expect(titled.smart).toBe(true);
		expect(titled.rule?.conditions).toHaveLength(1);
		expect(titled.items.map((item) => item.id)).toEqual(['t1', 't2', 't3', 't4']);
		expect(titled.items.map((item) => item.position)).toEqual([0, 1, 2, 3]);
		expect(titled.trackCount).toBe(4);
		expect(titled.coverUrl).toBe('/api/music/albums/album-t1/cover');
		expect(listPlaylists(USER).find((row) => row.id === titled.id)?.smart).toBe(true);
		expect(getPlaylistCards(USER, titled.id).entries.map((card) => card.id)).toEqual([
			't1',
			't2',
			't3',
			't4'
		]);
		const limited = createPlaylist(USER, {
			name: 'Two',
			rule: {
				conditions: [{ field: 'title', op: 'contains', value: 'track-t' }],
				sort: 'title',
				limit: 2
			}
		});
		expect(limited.items.map((item) => item.id)).toEqual(['t1', 't2']);
	});

	it('rejects item writes on smart playlists and re-evaluates edited rules', () => {
		const playlist = createPlaylist(USER, {
			name: 'Smart',
			rule: { conditions: [{ field: 'title', op: 'contains', value: 'track-t1' }] }
		});
		expect(playlist.items.map((item) => item.id)).toEqual(['t1']);
		expect(() => addPlaylistItems(USER, playlist.id, ['t2'])).toThrow(/smart playlists/i);
		expect(() => reorderPlaylistItems(USER, playlist.id, ['t1'])).toThrow(/smart playlists/i);
		expect(() => removePlaylistItem(USER, playlist.id, { trackId: 't1' })).toThrow(
			/smart playlists/i
		);

		const updated = updatePlaylist(USER, playlist.id, {
			rule: {
				conditions: [{ field: 'title', op: 'contains', value: 'track-t' }],
				sort: 'title',
				limit: 3
			}
		});
		expect(updated.items.map((item) => item.id)).toEqual(['t1', 't2', 't3']);
		expect(updated.trackCount).toBe(3);

		// Played state comes from the owner's own listening rows, not anyone else's.
		const playedAt = new Date().toISOString();
		testDb.db
			.insert(schema.musicPlayState)
			.values({ userId: USER, trackId: 't4', playCount: 2, lastPlayedAt: playedAt })
			.run();
		const played = createPlaylist(USER, {
			name: 'Played',
			rule: { conditions: [{ field: 'played', op: 'is', value: true }], sort: 'plays' }
		});
		expect(played.items.map((item) => item.id)).toEqual(['t4']);
		const otherUser = createPlaylist(OTHER, {
			name: 'Played elsewhere',
			rule: { conditions: [{ field: 'played', op: 'is', value: true }] }
		});
		expect(otherUser.items).toEqual([]);
	});

	it('rejects invalid smart rules before writing a playlist', () => {
		expect(() => createPlaylist(USER, { name: 'Bad', rule: { conditions: [] } })).toThrow(
			/at least one condition/i
		);
		expect(() =>
			createPlaylist(USER, {
				name: 'Bad',
				rule: { conditions: [{ field: 'genre', op: 'gte', value: 5 }] }
			})
		).toThrow(/does not apply/i);
		expect(listPlaylists(USER)).toEqual([]);
	});

	it('renames, updates description and deletes with its items', () => {
		const playlist = createPlaylist(USER, { name: 'Old', trackIds: ['t1'] });
		const renamed = updatePlaylist(USER, playlist.id, { name: 'New', description: null });
		expect(renamed.name).toBe('New');
		expect(renamed.description).toBeNull();
		deletePlaylist(USER, playlist.id);
		expect(listPlaylists(USER)).toEqual([]);
		expect(
			testDb.sqlite
				.prepare('SELECT count(*) FROM music_playlist_items WHERE playlist_id = ?')
				.pluck()
				.get(playlist.id)
		).toBe(0);
	});
});
