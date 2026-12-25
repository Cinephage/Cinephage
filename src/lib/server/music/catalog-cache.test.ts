import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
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

const { refreshMusicCatalog, readArtist, readAlbum, writeArtist } =
	await import('./catalog-cache.js');
const { musicBrainz } = await import('./musicbrainz.js');
const { artists } = await import('#lib/server/db/schema.js');

const group = (mbid: string, secondaryTypes: string[] = []) => ({
	mbid,
	title: mbid,
	primaryType: 'Album',
	secondaryTypes,
	firstReleaseDate: null,
	year: null,
	artist: { mbid: 'mine', name: 'Mine' }
});

beforeEach(() => {
	clearTestDb(testDb);
	vi.restoreAllMocks();
	testDb.db.insert(artists).values({ id: 'a1', mbid: 'mine', name: 'Mine' }).run();
	vi.spyOn(musicBrainz, 'getArtist').mockResolvedValue({
		mbid: 'mine',
		name: 'Mine'
	} as Awaited<ReturnType<typeof musicBrainz.getArtist>>);
	vi.spyOn(musicBrainz, 'getArtistReleaseGroups').mockResolvedValue({
		releaseGroups: [group('studio'), group('live', ['Live'])],
		total: 2
	});
});

afterAll(() => destroyTestDb(testDb));

describe('music catalog cache', () => {
	it('keeps library artists with album tracklists, leaving live sets for later', async () => {
		const tracklist = vi.spyOn(musicBrainz, 'getReleaseGroupWithTracklist').mockResolvedValue({
			group: group('studio'),
			release: { mbid: 'r1' }
		} as Awaited<ReturnType<typeof musicBrainz.getReleaseGroupWithTracklist>>);

		await expect(refreshMusicCatalog(null)).resolves.toEqual({
			artists: 1,
			albums: 1,
			failed: 0
		});
		expect(readArtist('mine')?.releaseGroups).toHaveLength(2);
		expect(readAlbum('studio')?.release.mbid).toBe('r1');
		expect(readAlbum('live')).toBeNull();

		// Nothing is stale and nothing is missing, so the next run asks for nothing.
		await refreshMusicCatalog(null);
		expect(tracklist).toHaveBeenCalledTimes(1);
		expect(musicBrainz.getArtist).toHaveBeenCalledTimes(1);
	});

	it('stops at its request budget', async () => {
		const tracklist = vi.spyOn(musicBrainz, 'getReleaseGroupWithTracklist');

		await refreshMusicCatalog(null, 2);

		expect(tracklist).not.toHaveBeenCalled();
	});

	it('stores nothing for an artist outside the library', () => {
		writeArtist('stranger', { artist: { mbid: 'stranger' } as never, releaseGroups: [] });

		expect(readArtist('stranger')).toBeNull();
	});
});
