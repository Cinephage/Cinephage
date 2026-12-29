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
	clearMusicProgress,
	getMusicProgress,
	listRecentAlbumIds,
	listRecentTracks,
	saveMusicProgress
} = await import('./listening.js');
const { getMusicHome } = await import('./home.js');
const { getQueueSeed } = await import('./queue.js');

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
	testDb.db
		.insert(schema.artists)
		.values({ id: 'artist-1', name: 'Daft Punk', genres: ['electronic'] })
		.run();
	testDb.db
		.insert(schema.mediaItems)
		.values({ id: 'mi-1', kind: 'album', title: 'Discovery' })
		.run();
	testDb.db
		.insert(schema.albums)
		.values({
			id: 'album-1',
			mediaItemId: 'mi-1',
			artistId: 'artist-1',
			title: 'Discovery',
			year: 2001,
			hasFile: true,
			added: '2026-12-20T00:00:00.000Z'
		})
		.run();
	for (const [id, title, position] of [
		['t1', 'One More Time', 1],
		['t2', 'Aerodynamic', 2],
		['t3', 'Digital Love', 3]
	] as const) {
		testDb.db
			.insert(schema.tracks)
			.values({
				id,
				albumId: 'album-1',
				title,
				position,
				trackNumber: position,
				duration: 300,
				hasFile: true
			})
			.run();
	}
}

beforeAll(() => {
	clearTestDb(testDb);
	testDb.sqlite.exec('DELETE FROM "user"');
	seedFixture();
});

beforeEach(() => {
	testDb.sqlite.exec('DELETE FROM music_play_state');
});

afterAll(() => destroyTestDb(testDb));

describe('music listening state', () => {
	it('counts one play per client session and keeps the latest position', () => {
		const first = saveMusicProgress(USER, {
			trackId: 't1',
			positionSec: 5,
			durationSec: 300,
			clientSessionId: 'sess-1',
			seq: 1,
			event: 'play'
		});
		expect(first.stale).toBe(false);
		expect(first.progress.playCount).toBe(1);

		const second = saveMusicProgress(USER, {
			trackId: 't1',
			positionSec: 45,
			durationSec: 300,
			clientSessionId: 'sess-1',
			seq: 2
		});
		expect(second.progress.playCount).toBe(1);
		expect(second.progress.positionSec).toBe(45);

		const replayed = saveMusicProgress(USER, {
			trackId: 't1',
			positionSec: 0,
			durationSec: 300,
			clientSessionId: 'sess-2',
			seq: 1,
			event: 'play'
		});
		expect(replayed.progress.playCount).toBe(2);
		expect(replayed.progress.positionSec).toBe(0);
	});

	it('ignores a late report from the same session', () => {
		saveMusicProgress(USER, {
			trackId: 't1',
			positionSec: 120,
			durationSec: 300,
			clientSessionId: 'sess-1',
			seq: 5
		});
		const stale = saveMusicProgress(USER, {
			trackId: 't1',
			positionSec: 30,
			durationSec: 300,
			clientSessionId: 'sess-1',
			seq: 4
		});
		expect(stale.stale).toBe(true);
		expect(stale.progress.positionSec).toBe(120);
	});

	it('marks completed at 95% and clears on request', () => {
		const done = saveMusicProgress(USER, {
			trackId: 't2',
			positionSec: 285,
			durationSec: 300,
			clientSessionId: 'sess-1',
			seq: 1
		});
		expect(done.progress.completed).toBe(true);
		clearMusicProgress(USER, 't2');
		expect(getMusicProgress(USER, 't2')).toBeNull();
	});

	it('keeps users apart and lists recents newest first', () => {
		saveMusicProgress(USER, {
			trackId: 't1',
			positionSec: 1,
			durationSec: 300,
			clientSessionId: 'sess-a'
		});
		saveMusicProgress(USER, {
			trackId: 't3',
			positionSec: 1,
			durationSec: 300,
			clientSessionId: 'sess-b'
		});
		saveMusicProgress(OTHER, {
			trackId: 't2',
			positionSec: 1,
			durationSec: 300,
			clientSessionId: 'sess-c'
		});
		expect(listRecentTracks(USER).map((card) => card.id)).toEqual(['t3', 't1']);
		expect(listRecentTracks(OTHER).map((card) => card.id)).toEqual(['t2']);
		expect(listRecentAlbumIds(USER)).toEqual(['album-1']);
		expect(getMusicProgress(USER, 't2')).toBeNull();
	});
});

describe('music home and queue seed', () => {
	it('returns counts and shelves, adding personal rows only with plays', () => {
		testDb.sqlite.exec('DELETE FROM music_play_state');
		const day = new Date('2026-12-25T12:00:00Z');
		const before = getMusicHome(USER, day);
		expect(before.counts).toEqual({ albums: 1, artists: 1, tracks: 3, playlists: 0 });
		expect(before.shelves.map((shelf) => shelf.id)).toEqual(['mixes', 'recently-added', 'artists']);
		expect(before.shelves[0]).toMatchObject({ title: 'Made for you', kind: 'mixes' });
		expect(before.shelves[0].items[0]).toMatchObject({
			id: 'electronic',
			title: 'Electronic Mix',
			trackCount: 3
		});
		expect(before.shelves[1].items[0]).toMatchObject({
			id: 'album-1',
			title: 'Discovery',
			artistName: 'Daft Punk',
			coverUrl: null
		});

		saveMusicProgress(USER, {
			trackId: 't1',
			positionSec: 10,
			durationSec: 300,
			clientSessionId: 'sess-1'
		});
		const after = getMusicHome(USER, day);
		expect(after.shelves.map((shelf) => shelf.id)).toEqual([
			'recently-played',
			'mixes',
			'recent-tracks',
			'recently-added',
			'artists'
		]);
		expect(after.shelves[0]).toMatchObject({
			title: 'Jump back in',
			kind: 'albums'
		});
		expect(after.shelves[2]).toMatchObject({ title: 'Recently played', kind: 'tracks' });
		const mixes = after.shelves.find((shelf) => shelf.id === 'mixes');
		expect(mixes?.items[0]).toMatchObject({ id: 'for-you', title: 'Your Mix', trackCount: 3 });
		const userMix = getQueueSeed('mix', 'for-you', USER);
		expect(userMix.status).toBe('ok');
		if (userMix.status === 'ok') {
			expect(userMix.queue.source).toEqual({ kind: 'mix', id: 'for-you', name: 'Your Mix' });
			expect(userMix.queue.entries).toHaveLength(3);
		}
		expect(getQueueSeed('mix', 'for-you', OTHER).status).toBe('missing');
	});

	it('seeds a queue in the natural order and 404s unknown sources', () => {
		const album = getQueueSeed('album', 'album-1', USER);
		expect(album.status).toBe('ok');
		if (album.status === 'ok') {
			expect(album.queue.source).toEqual({ kind: 'album', id: 'album-1', name: 'Discovery' });
			expect(album.queue.entries.map((card) => card.id)).toEqual(['t1', 't2', 't3']);
		}
		const artist = getQueueSeed('artist', 'artist-1', USER);
		expect(artist.status).toBe('ok');
		const mix = getQueueSeed('mix', 'electronic', USER);
		expect(mix.status).toBe('ok');
		if (mix.status === 'ok') {
			expect(mix.queue.source).toEqual({
				kind: 'mix',
				id: 'electronic',
				name: 'Electronic Mix'
			});
			expect(mix.queue.entries.map((card) => card.id).sort()).toEqual(['t1', 't2', 't3']);
		}
		expect(getQueueSeed('mix', 'nope', USER)).toEqual({ status: 'missing' });
		expect(getQueueSeed('album', 'nope', USER)).toEqual({ status: 'missing' });
		expect(getQueueSeed('bogus', 'x', USER)).toEqual({ status: 'invalid-kind' });
	});
});
