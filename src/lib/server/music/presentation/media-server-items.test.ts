/**
 * Pushing a streamed album's own metadata into the media server.
 *
 * The library is the source of truth here, and the server's copy is a cache of
 * what its scanner could read — which for a `.strm` shortcut is nothing but the
 * filename. What this must get right: a track that already matches costs no
 * call, a track the server has not scanned yet is reported rather than assumed,
 * and the album's own artist is written so it stops showing up unattributed.
 */
import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import * as schema from '#lib/server/db/schema.js';
import {
	createTestDb,
	clearTestDb,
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

import { MediaServerMusicIndex, type MusicLibraryClient } from './media-server-items.js';

const APP_ROOT = '/media-test/Music';
const SERVER_ROOT = '/media/Music';
const FOLDER = `${APP_ROOT}/Artist/Album (2001)`;
const SERVER_FOLDER = `${SERVER_ROOT}/Artist/Album (2001)`;

function serverItem(overrides: Record<string, unknown>): Record<string, unknown> {
	return { Type: 'Audio', ImageTags: {}, ...overrides };
}

function fakeClient(items: Record<string, unknown>[]): MusicLibraryClient & {
	listLibraryItems: ReturnType<typeof vi.fn>;
	updateLibraryItem: ReturnType<typeof vi.fn>;
	refreshItemImage: ReturnType<typeof vi.fn>;
} {
	return {
		listLibraryItems: vi.fn(async () => ({ items, total: items.length })),
		updateLibraryItem: vi.fn(async () => true),
		refreshItemImage: vi.fn(async () => true)
	};
}

function index(client: MusicLibraryClient) {
	return MediaServerMusicIndex.load({
		connections: [
			{
				server: {
					id: 's1',
					name: 'Jellyfin (dev)',
					serverType: 'jellyfin',
					pathMappings: [{ localPath: APP_ROOT, remotePath: SERVER_ROOT }]
				},
				client
			}
		]
	});
}

function seedAlbum(trackTitles: string[], albumPath: string = FOLDER): void {
	testDb.db.insert(schema.mediaItems).values({ id: 'mi-1', kind: 'album', title: 'Album' }).run();
	testDb.db.insert(schema.artists).values({ id: 'ar-1', name: 'Artist' }).run();
	testDb.db
		.insert(schema.albums)
		.values({
			id: 'al-1',
			mediaItemId: 'mi-1',
			artistId: 'ar-1',
			title: 'Album',
			year: 2001,
			path: albumPath
		})
		.run();
	testDb.db
		.insert(schema.tracks)
		.values(
			trackTitles.map((title, index) => ({
				id: `t-${index + 1}`,
				albumId: 'al-1',
				title,
				trackNumber: index + 1,
				discNumber: 1,
				position: index + 1
			}))
		)
		.run();
}

beforeEach(() => {
	clearTestDb(testDb);
});

afterAll(() => destroyTestDb(testDb));

describe('MediaServerMusicIndex.stampAlbum', () => {
	it('rewrites a track the server named after its file, and its album artist', async () => {
		seedAlbum(['First Song']);
		const client = fakeClient([
			serverItem({
				Id: 'a1',
				Path: `${SERVER_FOLDER}/01 First Song.strm`,
				Name: '01 First Song',
				Album: null,
				AlbumArtists: []
			}),
			{ Type: 'MusicAlbum', Id: 'alb', Path: SERVER_FOLDER, ImageTags: {} }
		]);

		const summary = await (await index(client)).stampAlbum('al-1');

		expect(summary.updated).toBe(1);
		expect(summary.missing).toBe(0);
		expect(client.updateLibraryItem).toHaveBeenCalledWith('a1', {
			Name: 'First Song',
			SortName: 'First Song',
			IndexNumber: 1,
			ParentIndexNumber: 1,
			Album: 'Album',
			AlbumArtist: 'Artist',
			AlbumArtists: [{ Name: 'Artist' }],
			LockData: true,
			LockedFields: ['Name']
		});
	});

	it('costs no call when the track already matches', async () => {
		seedAlbum(['First Song']);
		const client = fakeClient([
			serverItem({
				Id: 'a1',
				Path: `${SERVER_FOLDER}/01 First Song.strm`,
				Name: 'First Song',
				IndexNumber: 1,
				ParentIndexNumber: 1,
				Album: 'Album',
				AlbumArtists: [{ Name: 'Artist' }]
			}),
			{ Type: 'MusicAlbum', Id: 'alb', Path: SERVER_FOLDER, ImageTags: { Primary: 'x' } }
		]);

		const summary = await (await index(client)).stampAlbum('al-1');

		expect(summary).toMatchObject({ updated: 0, unchanged: 1, missing: 0 });
		expect(client.updateLibraryItem).not.toHaveBeenCalled();
	});

	it('reports tracks the server has not scanned yet instead of failing', async () => {
		seedAlbum(['First Song', 'Second Song']);
		const client = fakeClient([
			serverItem({
				Id: 'a1',
				Path: `${SERVER_FOLDER}/01 First Song.strm`,
				Name: 'First Song',
				IndexNumber: 1,
				ParentIndexNumber: 1,
				Album: 'Album',
				AlbumArtists: [{ Name: 'Artist' }]
			})
		]);

		const summary = await (await index(client)).stampAlbum('al-1');

		expect(summary).toMatchObject({ tracks: 2, unchanged: 1, missing: 1, updated: 0 });
	});

	it('nests later discs the way the shortcut writer does', async () => {
		seedAlbum(['First Song']);
		testDb.db
			.update(schema.tracks)
			.set({ discNumber: 2, trackNumber: 1 })
			.where(eq(schema.tracks.id, 't-1'))
			.run();
		const client = fakeClient([
			serverItem({
				Id: 'a1',
				Path: `${SERVER_FOLDER}/Disc 2/01 First Song.strm`,
				Name: '01 First Song'
			})
		]);

		const summary = await (await index(client)).stampAlbum('al-1');

		expect(summary.updated).toBe(1);
		expect(client.updateLibraryItem).toHaveBeenCalledWith(
			'a1',
			expect.objectContaining({ ParentIndexNumber: 2 })
		);
	});

	it('refreshes album art once a folder.jpg exists but the album has none', async () => {
		const folder = await mkdtemp(join(tmpdir(), 'music-stamp-'));
		try {
			await writeFile(join(folder, 'folder.jpg'), 'jpeg');
			seedAlbum(['First Song'], folder);
			const client = fakeClient([{ Type: 'MusicAlbum', Id: 'alb', Path: folder, ImageTags: {} }]);

			const summary = await (await index(client)).stampAlbum('al-1');

			expect(client.refreshItemImage).toHaveBeenCalledWith('alb');
			expect(summary.servers[0].artRefreshed).toBe(1);
		} finally {
			await rm(folder, { recursive: true, force: true });
		}
	});

	it('skips an album that has never been written to disk', async () => {
		seedAlbum(['First Song'], '');
		const summary = await (await index(fakeClient([]))).stampAlbum('al-1');
		expect(summary.skipped).toBe('no-folder');
	});

	it('skips cleanly when no media server is configured', async () => {
		seedAlbum(['First Song']);
		const noServers = await MediaServerMusicIndex.load({ connections: [] });
		expect((await noServers.stampAlbum('al-1')).skipped).toBe('no-servers');
	});
});
