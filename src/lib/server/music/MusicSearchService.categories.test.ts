import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	clearTestDb,
	createTestDb,
	destroyTestDb,
	type TestDatabase
} from '../../../test/db-helper';
import { albums, artists, mediaItems } from '#lib/server/db/schema.js';
import { DEFAULT_MUSIC_PROFILE } from './parse-release.js';

const testDb: TestDatabase = createTestDb();

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	}
}));

const searchMock = vi.fn();
vi.mock('#lib/server/indexers/IndexerManager.js', () => ({
	getIndexerManager: async () => ({ search: searchMock })
}));

const { musicSearchService } = await import('./MusicSearchService');

afterAll(() => destroyTestDb(testDb));

beforeEach(() => {
	clearTestDb(testDb);
	testDb.db.insert(artists).values({ id: 'artist', name: 'Some Artist' }).run();
	testDb.db.insert(mediaItems).values({ id: 'mi', kind: 'album', title: 'Some Album' }).run();
	testDb.db
		.insert(albums)
		.values({ id: 'album', mediaItemId: 'mi', artistId: 'artist', title: 'Some Album' })
		.run();
});

describe('MusicSearchService', () => {
	it('grades a release by the categories the indexer returned with it', async () => {
		searchMock.mockResolvedValue({
			releases: [{ title: 'Some Artist - Some Album (2023)', categories: [3000, 3040] }],
			indexerResults: [],
			searchTimeMs: 0
		});

		const { candidates } = await musicSearchService.searchForArtist('artist', {
			profile: DEFAULT_MUSIC_PROFILE
		});

		expect(candidates).toMatchObject([
			{ accepted: true, tierLabel: 'Lossless', format: 'unknown' }
		]);
	});
});
