/**
 * Scoped manual adds for music smart list items: one track, the whole album, or
 * the artist's studio discography. The album add and MusicBrainz browse are
 * mocked; item linking runs against the test SQLite database for real.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import * as schema from '#lib/server/db/schema.js';
import type { SmartListItemRecord, SmartListRecord } from '#lib/server/db/schema.js';
import type { MusicReleaseGroup } from '#lib/server/music/types.js';
import { createTestDb, destroyTestDb, type TestDatabase } from '../../../../test/db-helper.js';

const testDb: TestDatabase = createTestDb();

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	},
	get sqlite() {
		return testDb.sqlite;
	}
}));

const mocks = vi.hoisted(() => ({
	addAlbum: vi.fn(),
	getArtistReleaseGroups: vi.fn(),
	getReleaseGroup: vi.fn()
}));

vi.mock('#lib/server/music/add-album.js', () => ({
	addAlbumFromReleaseGroup: mocks.addAlbum
}));
vi.mock('#lib/server/music/musicbrainz.js', () => ({
	musicBrainz: {
		getArtistReleaseGroups: mocks.getArtistReleaseGroups,
		getReleaseGroup: mocks.getReleaseGroup
	}
}));

const { addMusicItem, addMusicWithScope } = await import('./add.js');

const LIST = {
	id: 'list-1',
	rootFolderId: 'root-1',
	autoAddMonitored: true,
	scoringProfileId: null
} as unknown as SmartListRecord;

function item(overrides: Partial<SmartListItemRecord> = {}): SmartListItemRecord {
	return {
		id: 'song-1',
		smartListId: 'list-1',
		mediaType: 'music',
		mbid: 'rec-1',
		musicItemKind: 'song',
		releaseGroupMbid: 'rg-1',
		artistName: 'Daft Punk',
		artistMbid: 'artist-1',
		title: 'Aerodynamic',
		inLibrary: false,
		position: 1,
		...overrides
	} as unknown as SmartListItemRecord;
}

function group(
	mbid: string,
	title: string,
	primaryType = 'Album',
	secondaryTypes: string[] = []
): MusicReleaseGroup {
	return {
		mbid,
		title,
		primaryType,
		secondaryTypes,
		artist: { mbid: 'artist-1', name: 'Daft Punk' }
	};
}

async function seedItems(rows: Array<{
	id: string;
	mbid: string;
	musicItemKind?: 'album' | 'song' | null;
	releaseGroupMbid?: string | null;
	position?: number;
}>) {
	for (const row of rows) {
		await testDb.db.insert(schema.smartListItems).values({
			id: row.id,
			smartListId: 'list-1',
			mediaType: 'music',
			mbid: row.mbid,
			musicItemKind: row.musicItemKind ?? 'album',
			releaseGroupMbid: row.releaseGroupMbid ?? null,
			title: `Title ${row.id}`,
			artistMbid: 'artist-1',
			position: row.position ?? 1
		});
	}
}

async function itemRow(id: string) {
	return (await testDb.db.select().from(schema.smartListItems).where(eq(schema.smartListItems.id, id)))[0];
}

async function seedAlbums(ids: string[]) {
	for (const id of ids) {
		await testDb.db.insert(schema.mediaItems).values({ id: `mi-${id}`, kind: 'album', title: `Album ${id}` });
		await testDb.db.insert(schema.albums).values({
			id,
			mediaItemId: `mi-${id}`,
			artistId: 'artist-row-1',
			title: `Album ${id}`
		});
	}
}

afterAll(() => destroyTestDb(testDb));

beforeEach(async () => {
	testDb.db.delete(schema.smartListItems).run();
	testDb.db.delete(schema.albums).run();
	testDb.db.delete(schema.mediaItems).run();
	testDb.db.delete(schema.artists).run();
	testDb.db.delete(schema.smartLists).run();
	mocks.addAlbum.mockReset();
	mocks.getArtistReleaseGroups.mockReset();
	mocks.getReleaseGroup.mockReset();
	mocks.getReleaseGroup.mockResolvedValue({ artist: { mbid: 'artist-1', name: 'Daft Punk' } });
	await testDb.db.insert(schema.artists).values({ id: 'artist-row-1', name: 'Daft Punk' });
	await seedAlbums(['album-1', 'album-2', 'album-x']);
	await testDb.db.insert(schema.smartLists).values({
		id: 'list-1',
		name: 'Listening',
		mediaType: 'music',
		filters: {},
		listSourceType: 'user-listening',
		externalSourceConfig: {}
	});
});

describe('addMusicWithScope: track', () => {
	it('adds the song\'s release group wanting only that track and links every item of that album', async () => {
		await seedItems([
			{ id: 'song-1', mbid: 'rec-1', musicItemKind: 'song', releaseGroupMbid: 'rg-1', position: 1 },
			{ id: 'song-2', mbid: 'rec-2', musicItemKind: 'song', releaseGroupMbid: 'rg-1', position: 2 },
			{ id: 'other', mbid: 'rg-9', musicItemKind: 'album', position: 3 }
		]);
		mocks.addAlbum.mockResolvedValue({ albumId: 'album-1', created: true });

		const result = await addMusicWithScope(LIST, item(), 'track');

		expect(result).toEqual({
			scope: 'track',
			albumsFound: 0,
			added: 1,
			alreadyInLibrary: 0,
			failed: 0,
			errors: []
		});
		expect(mocks.addAlbum).toHaveBeenCalledTimes(1);
		expect(mocks.addAlbum).toHaveBeenCalledWith(
			expect.objectContaining({
				mbid: 'rg-1',
				rootFolderId: 'root-1',
				onlyTracks: ['Aerodynamic'],
				monitored: true,
				search: false
			})
		);

		const linked = await itemRow('song-1');
		expect(linked.inLibrary).toBe(true);
		expect(linked.albumId).toBe('album-1');
		expect(linked.wasAutoAdded).toBe(false);
		expect((await itemRow('song-2')).inLibrary).toBe(true);
		expect((await itemRow('song-2')).albumId).toBe('album-1');
		expect((await itemRow('other')).inLibrary).toBe(false);
	});

	it('refuses an album item for the track scope and a missing root folder', async () => {
		const albumItem = item({ id: 'album-1', musicItemKind: 'album', mbid: 'rg-1', releaseGroupMbid: null });
		const wrongKind = await addMusicWithScope(LIST, albumItem, 'track');
		expect(wrongKind.failed).toBe(1);
		expect(wrongKind.errors[0].error).toContain('song item');

		const noRoot = await addMusicWithScope({ ...LIST, rootFolderId: null } as SmartListRecord, item(), 'track');
		expect(noRoot.failed).toBe(1);
		expect(noRoot.errors[0].error).toContain('root folder');
		expect(mocks.addAlbum).not.toHaveBeenCalled();
	});
});

describe('addMusicWithScope: album', () => {
	it('adds the whole release group for a song item (no onlyTracks)', async () => {
		await seedItems([
			{ id: 'song-1', mbid: 'rec-1', musicItemKind: 'song', releaseGroupMbid: 'rg-1' }
		]);
		mocks.addAlbum.mockResolvedValue({ albumId: 'album-1', created: true });

		const result = await addMusicWithScope(LIST, item(), 'album');

		expect(result.scope).toBe('album');
		expect(result.added).toBe(1);
		const call = mocks.addAlbum.mock.calls[0][0];
		expect(call.mbid).toBe('rg-1');
		expect(call.onlyTracks).toBeUndefined();
		expect((await itemRow('song-1')).albumId).toBe('album-1');
	});

	it('counts an album already in the library as already there, not as new', async () => {
		await seedItems([{ id: 'al-1', mbid: 'rg-2', musicItemKind: 'album' }]);
		mocks.addAlbum.mockResolvedValue({ albumId: 'album-2', created: false });

		const result = await addMusicWithScope(
			LIST,
			item({ id: 'al-1', musicItemKind: 'album', mbid: 'rg-2', releaseGroupMbid: null }),
			'album'
		);

		expect(result.added).toBe(0);
		expect(result.alreadyInLibrary).toBe(1);
		expect((await itemRow('al-1')).inLibrary).toBe(true);
	});
});

describe('addMusicWithScope: artist discography', () => {
	it('adds only studio albums and EPs, skips ones already stored and reports failures', async () => {
		await seedItems([
			{ id: 'song-1', mbid: 'rec-1', musicItemKind: 'song', releaseGroupMbid: 'g1' },
			{ id: 'al-owned', mbid: 'g2', musicItemKind: 'album' },
			{ id: 'unrelated', mbid: 'other-rg', musicItemKind: 'album' }
		]);
		mocks.getArtistReleaseGroups.mockResolvedValue({
			releaseGroups: [
				group('g1', 'Homework'),
				group('g2', 'Discovery', 'EP'),
				group('g3', 'Single One', 'Single'),
				group('g4', 'Alive 2007', 'Album', ['Live']),
				group('g5', 'Compilation', 'Album', ['Compilation']),
				group('g6', 'Random Access Memories')
			],
			total: 6
		});
		mocks.addAlbum
			.mockResolvedValueOnce({ albumId: 'album-1', created: true })
			.mockResolvedValueOnce({ albumId: 'album-2', created: false })
			.mockRejectedValueOnce(new Error('MusicBrainz timed out'));

		const result = await addMusicWithScope(LIST, item(), 'artist');

		expect(result.scope).toBe('artist');
		expect(result.albumsFound).toBe(3);
		expect(result.added).toBe(1);
		expect(result.alreadyInLibrary).toBe(1);
		expect(result.failed).toBe(1);
		expect(result.errors[0]).toMatchObject({ mbid: 'g6', title: 'Random Access Memories' });
		// g3 (Single), g4 (Live) and g5 (Compilation) never reach the add path.
		expect(mocks.addAlbum).toHaveBeenCalledTimes(3);
		expect(mocks.addAlbum.mock.calls.map((call) => call[0].mbid)).toEqual(['g1', 'g2', 'g6']);

		// The artist browse landed with the artist's own name and mbid.
		expect(mocks.getArtistReleaseGroups).toHaveBeenCalledWith(
			'artist-1',
			{ mbid: 'artist-1', name: 'Daft Punk' },
			{ limit: 100, offset: 0 }
		);
		const linkedSong = await itemRow('song-1');
		expect(linkedSong.inLibrary).toBe(true);
		expect(linkedSong.albumId).toBe('album-1');
		expect((await itemRow('al-owned')).inLibrary).toBe(true);
		expect((await itemRow('unrelated')).inLibrary).toBe(false);
	});

	it('reports each failed album and still links the ones that landed', async () => {
		await seedItems([{ id: 'song-1', mbid: 'rec-1', musicItemKind: 'song', releaseGroupMbid: 'g1' }]);
		mocks.getArtistReleaseGroups.mockResolvedValue({
			releaseGroups: [group('g1', 'Homework'), group('g2', 'Discovery')],
			total: 2
		});
		mocks.addAlbum
			.mockResolvedValueOnce({ albumId: 'album-1', created: true })
			.mockRejectedValueOnce(new Error('MusicBrainz timed out'));

		const result = await addMusicWithScope(LIST, item(), 'artist');

		expect(result.added).toBe(1);
		expect(result.failed).toBe(1);
		expect(result.errors).toEqual([expect.objectContaining({ mbid: 'g2', title: 'Discovery', error: 'MusicBrainz timed out' })]);
		expect((await itemRow('song-1')).inLibrary).toBe(true);
	});

	it('pages through the MusicBrainz browse until the artist total is covered', async () => {
		const firstPage = Array.from({ length: 100 }, (_, index) => group(`pg1-${index}`, `Album ${index}`));
		mocks.getArtistReleaseGroups
			.mockResolvedValueOnce({ releaseGroups: firstPage, total: 101 })
			.mockResolvedValueOnce({ releaseGroups: [group('pg2-0', 'Last Album')], total: 101 });
		mocks.addAlbum.mockResolvedValue({ albumId: 'album-x', created: true });

		const result = await addMusicWithScope(LIST, item(), 'artist');

		expect(mocks.getArtistReleaseGroups).toHaveBeenCalledTimes(2);
		expect(mocks.getArtistReleaseGroups.mock.calls[1][2]).toEqual({ limit: 100, offset: 100 });
		expect(result.albumsFound).toBe(101);
	});

	it('resolves the artist from the release group when the item has no artist id', async () => {
		await seedItems([
			{ id: 'song-1', mbid: 'rec-1', musicItemKind: 'song', releaseGroupMbid: 'rg-1' }
		]);
		mocks.getArtistReleaseGroups.mockResolvedValue({
			releaseGroups: [group('gx', 'Only Album')],
			total: 1
		});
		mocks.addAlbum.mockResolvedValue({ albumId: 'album-1', created: true });

		const result = await addMusicWithScope(LIST, item({ artistMbid: null }), 'artist');

		expect(mocks.getReleaseGroup).toHaveBeenCalledWith('rg-1');
		expect(mocks.getArtistReleaseGroups).toHaveBeenCalledWith(
			'artist-1',
			expect.objectContaining({ mbid: 'artist-1' }),
			expect.anything()
		);
		expect(result.added).toBe(1);
	});

	it('fails cleanly without an artist id or when the artist has no studio releases', async () => {
		const noArtist = await addMusicWithScope(
			LIST,
			item({ artistMbid: null, releaseGroupMbid: null }),
			'artist'
		);
		expect(noArtist.failed).toBe(1);
		expect(noArtist.errors[0].error).toContain('artist id');
		expect(mocks.getReleaseGroup).not.toHaveBeenCalled();

		mocks.getArtistReleaseGroups.mockResolvedValue({ releaseGroups: [], total: 0 });
		const none = await addMusicWithScope(LIST, item(), 'artist');
		expect(none.failed).toBe(1);
		expect(none.albumsFound).toBe(0);
	});
});

describe('addMusicItem: auto-add scope for a picked song', () => {
	it('wants only the picked track by default', async () => {
		await seedItems([
			{ id: 'song-1', mbid: 'rec-1', musicItemKind: 'song', releaseGroupMbid: 'rg-1' }
		]);
		mocks.addAlbum.mockResolvedValue({ albumId: 'album-1', created: true });

		const result = await addMusicItem(LIST, item(), { auto: true });

		expect(result.success).toBe(true);
		expect(mocks.addAlbum.mock.calls[0][0]).toMatchObject({
			mbid: 'rg-1',
			onlyTracks: ['Aerodynamic']
		});
		const row = await itemRow('song-1');
		expect(row.wasAutoAdded).toBe(true);
		expect(row.autoAddedAt).toBeTruthy();
	});

	it('stores the whole album when scope is album', async () => {
		await seedItems([
			{ id: 'song-1', mbid: 'rec-1', musicItemKind: 'song', releaseGroupMbid: 'rg-1' }
		]);
		mocks.addAlbum.mockResolvedValue({ albumId: 'album-1', created: true });

		const result = await addMusicItem(LIST, item(), { auto: true, scope: 'album' });

		expect(result.success).toBe(true);
		const call = mocks.addAlbum.mock.calls[0][0];
		expect(call.mbid).toBe('rg-1');
		expect(call.onlyTracks).toBeUndefined();
		expect((await itemRow('song-1')).albumId).toBe('album-1');
	});
});
