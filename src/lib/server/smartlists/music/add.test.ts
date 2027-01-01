/**
 * Music smart-list adds: one list-level add scope (track / album / artist)
 * applied to auto-add and manual defaults, with manual overrides. The track
 * limit caps single-track wants only; albums and discographies bypass it.
 * Album adds, searches and the MusicBrainz browse are mocked; item linking
 * runs against the test SQLite database for real.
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
	getReleaseGroup: vi.fn(),
	searchAlbums: vi.fn()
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
vi.mock('#lib/server/music/MusicAutoSearch.js', () => ({
	searchAddedAlbums: mocks.searchAlbums
}));

const { addMusicItem, addMusicItems, addMusicWithScope } = await import('./add.js');

const LIST = {
	id: 'list-1',
	rootFolderId: 'root-1',
	autoAddMonitored: true,
	scoringProfileId: null,
	addScope: 'track'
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

async function seedItems(
	rows: Array<{
		id: string;
		mbid: string;
		musicItemKind?: 'album' | 'song' | null;
		releaseGroupMbid?: string | null;
		artistMbid?: string | null;
		position?: number;
	}>
) {
	for (const row of rows) {
		await testDb.db.insert(schema.smartListItems).values({
			id: row.id,
			smartListId: 'list-1',
			mediaType: 'music',
			mbid: row.mbid,
			musicItemKind: row.musicItemKind ?? 'album',
			releaseGroupMbid: row.releaseGroupMbid ?? null,
			title: `Title ${row.id}`,
			artistMbid: row.artistMbid === undefined ? 'artist-1' : row.artistMbid,
			position: row.position ?? 1
		});
	}
}

async function itemRow(id: string) {
	return (
		await testDb.db.select().from(schema.smartListItems).where(eq(schema.smartListItems.id, id))
	)[0];
}

async function seedAlbums(ids: string[]) {
	for (const id of ids) {
		await testDb.db
			.insert(schema.mediaItems)
			.values({ id: `mi-${id}`, kind: 'album', title: `Album ${id}` });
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
	mocks.searchAlbums.mockReset();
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

describe('track scope', () => {
	it('adds the song release group wanting only that track and links every item of that album', async () => {
		await seedItems([
			{ id: 'song-1', mbid: 'rec-1', musicItemKind: 'song', releaseGroupMbid: 'rg-1', position: 1 },
			{ id: 'song-2', mbid: 'rec-2', musicItemKind: 'song', releaseGroupMbid: 'rg-1', position: 2 },
			{ id: 'other', mbid: 'rg-9', musicItemKind: 'album', position: 3 }
		]);
		mocks.addAlbum.mockResolvedValue({ albumId: 'album-1', created: true });

		const result = await addMusicWithScope(LIST, item(), 'track');

		expect(result).toEqual({
			albumsFound: 0,
			added: 1,
			alreadyInLibrary: 0,
			tracksAdded: 1,
			tracksDeferred: 0,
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

	it('refuses an album item for the track override and a missing root folder', async () => {
		const albumItem = item({
			id: 'album-1',
			musicItemKind: 'album',
			mbid: 'rg-1',
			releaseGroupMbid: null
		});
		const wrongKind = await addMusicWithScope(LIST, albumItem, 'track');
		expect(wrongKind.failed).toBe(1);
		expect(wrongKind.errors[0].error).toContain('song item');

		const noRoot = await addMusicWithScope(
			{ ...LIST, rootFolderId: null } as SmartListRecord,
			item(),
			'track'
		);
		expect(noRoot.failed).toBe(1);
		expect(noRoot.errors[0].error).toContain('root folder');
		expect(mocks.addAlbum).not.toHaveBeenCalled();
	});
});

describe('album scope', () => {
	it('adds the whole release group for a song item (no onlyTracks)', async () => {
		await seedItems([
			{ id: 'song-1', mbid: 'rec-1', musicItemKind: 'song', releaseGroupMbid: 'rg-1' }
		]);
		mocks.addAlbum.mockResolvedValue({ albumId: 'album-1', created: true });

		const result = await addMusicWithScope(LIST, item(), 'album');

		expect(result).toEqual({
			albumsFound: 0,
			added: 1,
			alreadyInLibrary: 0,
			tracksAdded: 0,
			tracksDeferred: 0,
			failed: 0,
			errors: []
		});
		const call = mocks.addAlbum.mock.calls[0][0];
		expect(call.mbid).toBe('rg-1');
		expect(call.onlyTracks).toBeUndefined();
		expect((await itemRow('song-1')).albumId).toBe('album-1');
	});

	it('adds an album item by its own MusicBrainz id and links its song rows', async () => {
		await seedItems([
			{ id: 'al-1', mbid: 'rg-9', musicItemKind: 'album', releaseGroupMbid: null },
			{ id: 'song-2', mbid: 'rec-2', musicItemKind: 'song', releaseGroupMbid: 'rg-9' }
		]);
		mocks.addAlbum.mockResolvedValue({ albumId: 'album-2', created: true });

		const result = await addMusicWithScope(
			LIST,
			item({ id: 'al-1', musicItemKind: 'album', mbid: 'rg-9' }),
			'album'
		);

		expect(result.failed).toBe(0);
		expect(mocks.addAlbum.mock.calls[0][0].mbid).toBe('rg-9');
		expect((await itemRow('al-1')).inLibrary).toBe(true);
		expect((await itemRow('song-2')).inLibrary).toBe(true);
	});

	it('links an album the library already owns without calling search', async () => {
		await seedItems([
			{ id: 'song-1', mbid: 'rec-1', musicItemKind: 'song', releaseGroupMbid: 'rg-1' }
		]);
		mocks.addAlbum.mockResolvedValue({ albumId: 'album-1', created: false });

		const result = await addMusicItems(LIST, [{ item: item(), scope: 'album' }], { search: true });

		expect(result.added).toBe(0);
		expect(result.alreadyInLibrary).toBe(1);
		expect(mocks.searchAlbums).not.toHaveBeenCalled();
	});

	it('searches each newly created album when search is requested', async () => {
		await seedItems([
			{ id: 'song-1', mbid: 'rec-1', musicItemKind: 'song', releaseGroupMbid: 'rg-1' }
		]);
		mocks.addAlbum.mockResolvedValue({ albumId: 'album-1', created: true });

		await addMusicItems(LIST, [{ item: item(), scope: 'album' }], { search: true });

		expect(mocks.searchAlbums).toHaveBeenCalledTimes(1);
		expect(mocks.searchAlbums).toHaveBeenCalledWith([
			{ id: 'album-1', title: 'Album album-1', artistName: 'Daft Punk' }
		]);
	});
});

describe('artist discography scope', () => {
	it('adds every studio album and EP and counts the owned ones', async () => {
		mocks.addAlbum.mockImplementation(async ({ mbid }: { mbid: string }) =>
			mbid === 'rg-owned'
				? { albumId: 'album-1', created: false }
				: { albumId: `album-${mbid}`, created: true }
		);
		mocks.getArtistReleaseGroups.mockResolvedValue({
			releaseGroups: [
				group('rg-one', 'One'),
				group('rg-two', 'Two', 'EP'),
				group('rg-owned', 'Owned'),
				group('rg-live', 'Live', 'Album', ['Live']),
				group('rg-single', 'Single', 'Single'),
				group('rg-comp', 'Best Of', 'Album', ['Compilation'])
			],
			total: 6
		});

		const result = await addMusicWithScope(LIST, item(), 'artist');

		expect(result.albumsFound).toBe(3);
		expect(result.added).toBe(2);
		expect(result.alreadyInLibrary).toBe(1);
		expect(result.failed).toBe(0);
		expect(mocks.addAlbum.mock.calls.map((call) => call[0].mbid)).toEqual([
			'rg-one',
			'rg-two',
			'rg-owned'
		]);
		const call = mocks.addAlbum.mock.calls[0][0];
		expect(call.onlyTracks).toBeUndefined();
		expect(call.search).toBe(false);
	});

	it('resolves a missing artist id from the release group', async () => {
		await seedItems([
			{
				id: 'song-1',
				mbid: 'rec-1',
				musicItemKind: 'song',
				releaseGroupMbid: 'rg-1',
				artistMbid: null
			}
		]);
		mocks.getArtistReleaseGroups.mockResolvedValue({
			releaseGroups: [group('rg-one', 'One')],
			total: 1
		});
		mocks.addAlbum.mockResolvedValue({ albumId: 'album-9', created: true });

		const result = await addMusicWithScope(LIST, item({ artistMbid: null }), 'artist');

		expect(mocks.getReleaseGroup).toHaveBeenCalledWith('rg-1');
		expect(result.failed).toBe(0);
		expect(result.added).toBe(1);
	});

	it('reports a missing artist id and an empty catalogue as failures', async () => {
		mocks.getReleaseGroup.mockResolvedValue({ artist: null });
		const noArtist = await addMusicWithScope(
			LIST,
			item({ artistMbid: null, releaseGroupMbid: 'rg-1' }),
			'artist'
		);
		expect(noArtist.failed).toBe(1);
		expect(noArtist.errors[0].error).toContain('artist id');

		mocks.getArtistReleaseGroups.mockResolvedValue({ releaseGroups: [], total: 0 });
		const empty = await addMusicWithScope(LIST, item(), 'artist');
		expect(empty.failed).toBe(1);
		expect(empty.errors[0].error).toContain('no albums or EPs');
		expect(mocks.addAlbum).not.toHaveBeenCalled();
	});

	it('collapses repeated picks of the same artist into one discography per call', async () => {
		await seedItems([
			{
				id: 'song-1',
				mbid: 'rec-1',
				musicItemKind: 'song',
				releaseGroupMbid: 'rg-one',
				position: 1
			},
			{
				id: 'song-2',
				mbid: 'rec-2',
				musicItemKind: 'song',
				releaseGroupMbid: 'rg-two',
				position: 2
			}
		]);
		mocks.getArtistReleaseGroups.mockResolvedValue({
			releaseGroups: [group('rg-one', 'One'), group('rg-two', 'Two')],
			total: 2
		});
		mocks.addAlbum.mockImplementation(async ({ mbid }: { mbid: string }) => ({
			albumId: mbid === 'rg-one' ? 'album-1' : 'album-2',
			created: true
		}));

		const entries = [
			{ item: item({ id: 'song-1', releaseGroupMbid: 'rg-one' }) },
			{ item: item({ id: 'song-2', releaseGroupMbid: 'rg-two' }) }
		];
		const result = await addMusicItems({ ...LIST, addScope: 'artist' } as SmartListRecord, entries);

		expect(mocks.getArtistReleaseGroups).toHaveBeenCalledTimes(1);
		expect(result.albumsFound).toBe(2);
		expect(result.added).toBe(2);
		expect(mocks.addAlbum).toHaveBeenCalledTimes(2);
		expect((await itemRow('song-1')).inLibrary).toBe(true);
		expect((await itemRow('song-2')).inLibrary).toBe(true);
		expect((await itemRow('song-2')).albumId).toBe('album-2');
	});
});

describe('the list add scope and the track limit', () => {
	it('uses the list scope when the entry has no manual override', async () => {
		await seedItems([
			{ id: 'song-1', mbid: 'rec-1', musicItemKind: 'song', releaseGroupMbid: 'rg-1' }
		]);
		mocks.getArtistReleaseGroups.mockResolvedValue({
			releaseGroups: [group('rg-one', 'One'), group('rg-two', 'Two')],
			total: 2
		});
		mocks.addAlbum.mockResolvedValue({ albumId: 'album-1', created: true });

		const result = await addMusicItems({ ...LIST, addScope: 'artist' } as SmartListRecord, [
			{ item: item() }
		]);

		expect(result.albumsFound).toBe(2);
		expect(result.added).toBe(2);
		expect(mocks.addAlbum).toHaveBeenCalledTimes(2);
	});

	it('caps only single-track wants at the track limit and defers the rest', async () => {
		await seedItems([
			{ id: 'song-1', mbid: 'rec-1', musicItemKind: 'song', releaseGroupMbid: 'rg-1', position: 1 },
			{ id: 'song-2', mbid: 'rec-2', musicItemKind: 'song', releaseGroupMbid: 'rg-2', position: 2 },
			{ id: 'song-3', mbid: 'rec-3', musicItemKind: 'song', releaseGroupMbid: 'rg-3', position: 3 }
		]);
		mocks.addAlbum.mockResolvedValue({ albumId: 'album-1', created: true });

		const result = await addMusicItems(
			LIST,
			[
				{ item: item({ id: 'song-1', releaseGroupMbid: 'rg-1' }) },
				{ item: item({ id: 'song-2', releaseGroupMbid: 'rg-2' }) },
				{ item: item({ id: 'song-3', releaseGroupMbid: 'rg-3' }) }
			],
			{ trackLimit: 1 }
		);

		expect(result.tracksAdded).toBe(1);
		expect(result.tracksDeferred).toBe(2);
		expect(mocks.addAlbum).toHaveBeenCalledTimes(1);
		expect(mocks.addAlbum.mock.calls[0][0].onlyTracks).toEqual(['Aerodynamic']);
		expect((await itemRow('song-1')).inLibrary).toBe(true);
		expect((await itemRow('song-2')).inLibrary).toBe(false);
		expect((await itemRow('song-3')).inLibrary).toBe(false);
	});

	it('lets album picks and discographies bypass the track limit on a mixed list', async () => {
		await seedItems([
			{
				id: 'song-1',
				mbid: 'rec-1',
				musicItemKind: 'song',
				releaseGroupMbid: 'rg-song',
				position: 1
			},
			{
				id: 'song-2',
				mbid: 'rec-2',
				musicItemKind: 'song',
				releaseGroupMbid: 'rg-song2',
				position: 2
			},
			{ id: 'al-1', mbid: 'rg-album', musicItemKind: 'album', releaseGroupMbid: null, position: 3 }
		]);
		mocks.addAlbum.mockResolvedValue({ albumId: 'album-1', created: true });
		const list = { ...LIST, addScope: 'track' } as SmartListRecord;

		const trackList = await addMusicItems(
			list,
			[
				{ item: item({ id: 'song-1', releaseGroupMbid: 'rg-song' }) },
				{ item: item({ id: 'song-2', releaseGroupMbid: 'rg-song2' }) },
				{
					item: item({
						id: 'al-1',
						musicItemKind: 'album',
						mbid: 'rg-album',
						releaseGroupMbid: null
					})
				}
			],
			{ trackLimit: 1 }
		);

		expect(trackList.tracksAdded).toBe(1);
		expect(trackList.tracksDeferred).toBe(1);
		expect(trackList.added).toBe(2);
		expect(mocks.addAlbum.mock.calls.map((call) => call[0].mbid)).toEqual(['rg-song', 'rg-album']);
		expect((await itemRow('al-1')).inLibrary).toBe(true);

		mocks.addAlbum.mockClear();
		mocks.getArtistReleaseGroups.mockResolvedValue({
			releaseGroups: [group('rg-one', 'One'), group('rg-two', 'Two'), group('rg-three', 'Three')],
			total: 3
		});
		const discographyList = await addMusicItems(
			{ ...list, addScope: 'artist' } as SmartListRecord,
			[{ item: item({ id: 'song-1', releaseGroupMbid: 'rg-song' }) }],
			{ trackLimit: 1 }
		);
		expect(discographyList.added).toBe(3);
		expect(discographyList.tracksDeferred).toBe(0);
		expect(mocks.addAlbum).toHaveBeenCalledTimes(3);
	});

	it('marks every row linked by an auto-add call with the automation flags', async () => {
		await seedItems([
			{
				id: 'song-1',
				mbid: 'rec-1',
				musicItemKind: 'song',
				releaseGroupMbid: 'rg-album',
				position: 1
			},
			{ id: 'al-1', mbid: 'rg-album', musicItemKind: 'album', releaseGroupMbid: null, position: 2 }
		]);
		mocks.addAlbum.mockResolvedValue({ albumId: 'album-1', created: true });

		await addMusicItems(
			LIST,
			[
				{
					item: item({
						id: 'al-1',
						musicItemKind: 'album',
						mbid: 'rg-album',
						releaseGroupMbid: null
					}),
					scope: 'album'
				}
			],
			{ auto: true }
		);

		for (const id of ['song-1', 'al-1']) {
			const row = await itemRow(id);
			expect(row.inLibrary).toBe(true);
			expect(row.wasAutoAdded).toBe(true);
			expect(row.autoAddedAt).toBeTruthy();
		}
	});
});

describe('addMusicItem wrapper', () => {
	it('returns success when nothing failed and the first error otherwise', async () => {
		await seedItems([
			{ id: 'song-1', mbid: 'rec-1', musicItemKind: 'song', releaseGroupMbid: 'rg-1' }
		]);
		mocks.addAlbum.mockResolvedValue({ albumId: 'album-1', created: true });
		const ok = await addMusicItem(LIST, item());
		expect(ok).toEqual({ success: true });

		await seedItems([
			{ id: 'song-2', mbid: 'rec-2', musicItemKind: 'song', releaseGroupMbid: 'rg-2' }
		]);
		mocks.addAlbum.mockRejectedValueOnce(new Error('boom'));
		const bad = await addMusicItem(LIST, item({ id: 'song-2', releaseGroupMbid: 'rg-2' }));
		expect(bad).toEqual({ success: false, error: 'boom' });
	});
});
