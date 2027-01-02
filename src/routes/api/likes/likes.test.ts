/**
 * Endpoint tests for likes: a viewer reads and changes only their own rows,
 * the toggle is idempotent, unknown kinds and items are refused.
 */
import { describe, it, expect, afterAll, beforeEach, vi } from 'vitest';
import {
	createTestDb,
	destroyTestDb,
	clearTestDb,
	type TestDatabase
} from '../../../test/db-helper';
import { albums, artists, mediaItems, mediaLikes, tracks, user } from '#lib/server/db/schema.js';
import { createTestUser } from '../../../test/fixtures/auth.js';
import { api } from '../../../test/api-helper.js';

const testDb: TestDatabase = createTestDb();

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	}
}));

const { GET, POST, DELETE } = await import('./+server.js');

// api-helper synthesizes these exact ids for auth:'user' / auth:'admin'.
const VIEWER_ID = 'test-user-user';
const TRACK_ID = 'like-track-1';

afterAll(() => destroyTestDb(testDb));

beforeEach(() => {
	clearTestDb(testDb);
	testDb.db.delete(mediaLikes).run();
	testDb.db.delete(tracks).run();
	testDb.db.delete(albums).run();
	testDb.db.delete(mediaItems).run();
	testDb.db.delete(artists).run();
	testDb.db.delete(user).run();
	testDb.db
		.insert(user)
		.values([
			createTestUser({ id: VIEWER_ID, username: 'viewer', email: 'v@test.local', role: 'user' }),
			createTestUser({
				id: 'test-admin-user',
				username: 'admin',
				email: 'a@test.local',
				role: 'admin'
			})
		])
		.run();
	testDb.db.insert(artists).values({ id: 'like-artist', name: 'Like Artist' }).run();
	testDb.db.insert(mediaItems).values({ id: 'like-mi', kind: 'album', title: 'Like Album' }).run();
	testDb.db
		.insert(albums)
		.values({
			id: 'like-album',
			mediaItemId: 'like-mi',
			artistId: 'like-artist',
			title: 'Like Album'
		})
		.run();
	testDb.db
		.insert(tracks)
		.values({ id: TRACK_ID, albumId: 'like-album', title: 'Like Track' })
		.run();
});

describe('likes API', () => {
	it('likes one track for the signed-in viewer and lists it back', async () => {
		const liked = await api.post(POST, { kind: 'music-track', id: TRACK_ID }, { auth: 'user' });
		expect(liked.status).toBe(200);
		expect(liked.data).toEqual({ liked: true });

		// Liking twice is idempotent: still one row.
		const again = await api.post(POST, { kind: 'music-track', id: TRACK_ID }, { auth: 'user' });
		expect(again.status).toBe(200);
		expect(testDb.db.select().from(mediaLikes).all()).toHaveLength(1);
		expect(testDb.db.select().from(mediaLikes).all()[0].userId).toBe(VIEWER_ID);

		const list = await api.get(GET, {
			url: 'http://localhost/api/likes?kind=music-track',
			auth: 'user'
		});
		expect(list.status).toBe(200);
		expect(list.data).toEqual({ ids: [TRACK_ID] });
	});

	it('unlikes only the caller row and is idempotent too', async () => {
		await api.post(POST, { kind: 'music-track', id: TRACK_ID }, { auth: 'user' });
		const removed = await api.delete(
			DELETE,
			{ kind: 'music-track', id: TRACK_ID },
			{ auth: 'user' }
		);
		expect(removed.status).toBe(200);
		expect(removed.data).toEqual({ liked: false });
		await api.delete(DELETE, { kind: 'music-track', id: TRACK_ID }, { auth: 'user' });

		const list = await api.get(GET, {
			url: 'http://localhost/api/likes?kind=music-track',
			auth: 'user'
		});
		expect(list.data).toEqual({ ids: [] });
	});

	it('keeps each account likes separate', async () => {
		await api.post(POST, { kind: 'music-track', id: TRACK_ID }, { auth: 'user' });
		const adminList = await api.get(GET, {
			url: 'http://localhost/api/likes?kind=music-track',
			auth: 'admin'
		});
		expect(adminList.data).toEqual({ ids: [] });

		await api.delete(DELETE, { kind: 'music-track', id: TRACK_ID }, { auth: 'admin' });
		const viewerList = await api.get(GET, {
			url: 'http://localhost/api/likes?kind=music-track',
			auth: 'user'
		});
		expect(viewerList.data).toEqual({ ids: [TRACK_ID] });
	});

	it('refuses an unknown kind, a missing kind, an unknown track and an anonymous caller', async () => {
		const badKind = await api.post(POST, { kind: 'book', id: TRACK_ID }, { auth: 'user' });
		expect(badKind.status).toBe(400);

		const noKind = await api.get(GET, { url: 'http://localhost/api/likes', auth: 'user' });
		expect(noKind.status).toBe(400);

		const unknownTrack = await api.post(
			POST,
			{ kind: 'music-track', id: 'not-a-track' },
			{ auth: 'user' }
		);
		expect(unknownTrack.status).toBe(404);

		const anonymous = await api.post(POST, { kind: 'music-track', id: TRACK_ID }, { auth: false });
		expect(anonymous.status).toBe(401);
	});
});
