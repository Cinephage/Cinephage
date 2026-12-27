import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createTestDb, destroyTestDb, type TestDatabase } from '../../../test/db-helper.js';
import {
	episodeFiles,
	episodes,
	movieFiles,
	movies,
	rootFolders,
	series,
	subtitles
} from '#lib/server/db/schema.js';

const testDb: TestDatabase = createTestDb();

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	},
	get sqlite() {
		return testDb.sqlite;
	},
	initializeDatabase: vi.fn().mockResolvedValue(undefined)
}));

import { loadStorageLayoutData } from './layout-data.js';

beforeAll(async () => {
	const { db } = testDb;
	await db.insert(rootFolders).values([
		{ id: 'films', name: 'Films', path: '/nowhere/films', mediaType: 'movie' },
		{ id: 'shows', name: 'Shows', path: '/nowhere/shows', mediaType: 'tv' }
	]);
	await db.insert(movies).values([
		{ id: 'movie', tmdbId: 1, title: 'A film', path: 'A film', rootFolderId: 'films' },
		{ id: 'detached', tmdbId: 2, title: 'No folder', path: 'No folder' }
	]);
	await db
		.insert(movieFiles)
		.values({ id: 'mf', movieId: 'movie', relativePath: 'a.mkv', size: 1000 });
	await db
		.insert(series)
		.values({ id: 'show', tmdbId: 3, title: 'A show', path: 'A show', rootFolderId: 'shows' });
	await db
		.insert(episodes)
		.values({ id: 'episode', seriesId: 'show', seasonNumber: 1, episodeNumber: 1 });
	await db.insert(episodeFiles).values({
		id: 'ef',
		seriesId: 'show',
		seasonNumber: 1,
		episodeIds: ['episode'],
		relativePath: 'e.mkv',
		size: 2000
	});
	const subtitle = { language: 'en', format: 'srt' };
	await db.insert(subtitles).values([
		{ ...subtitle, movieId: 'movie', relativePath: 'a.en.srt', size: 10 },
		{ ...subtitle, movieId: 'movie', relativePath: 'a.fr.srt', size: 20 },
		{ ...subtitle, movieId: 'movie', relativePath: 'a.de.srt', size: null },
		{ ...subtitle, movieId: 'detached', relativePath: 'n.en.srt', size: 400 },
		{ ...subtitle, episodeId: 'episode', relativePath: 'e.en.srt', size: 5 }
	]);
});

afterAll(() => destroyTestDb(testDb));

describe('loadStorageLayoutData', () => {
	it('counts subtitles in the size of their root folder, not in its items', async () => {
		const { rootFolderBreakdown } = (await loadStorageLayoutData()).storage;
		const byId = new Map(rootFolderBreakdown.map((folder) => [folder.id, folder]));

		expect(byId.get('films')).toMatchObject({ usedBytes: 1030, itemCount: 1 });
		expect(byId.get('shows')).toMatchObject({ usedBytes: 2005, itemCount: 1 });
	});
});
