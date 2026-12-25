import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createTestDb, destroyTestDb, type TestDatabase } from '../../../test/db-helper.js';
import { albums, artists, mediaItems, tracks } from '#lib/server/db/schema.js';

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

import { db } from '#lib/server/db/index.js';
import { matchPlayableTracks } from './library-overlay.js';

const page = (title: string, trackNumber: number) => ({ title, discNumber: 1, trackNumber });

beforeAll(async () => {
	await db.insert(artists).values({ id: 'artist', name: 'Artist' });
	for (const [id, streamSource] of [
		['files', null],
		['stream', 'cinephage-stream']
	] as const) {
		await db.insert(mediaItems).values({ id: `item-${id}`, kind: 'music', title: id });
		await db
			.insert(albums)
			.values({ id, title: id, artistId: 'artist', mediaItemId: `item-${id}`, streamSource });
	}
	await db.insert(tracks).values([
		{ id: 'a', albumId: 'files', title: 'Tim McGraw', trackNumber: 1, hasFile: true },
		{ id: 'b', albumId: 'files', title: 'Picture to Burn', trackNumber: 2, hasFile: false },
		{ id: 'c', albumId: 'stream', title: 'Our Song', trackNumber: 1, hasFile: false }
	]);
});

afterAll(() => destroyTestDb(testDb));

describe('matchPlayableTracks', () => {
	it('matches only tracks that have a file, whatever order the catalog lists them', () => {
		expect(
			matchPlayableTracks('files', [page('Picture To Burn', 1), page('Tim McGraw', 2)])
		).toEqual([null, 'a']);
	});

	it('counts every track of a streaming album, which has no files of its own', () => {
		expect(matchPlayableTracks('stream', [page('Our Song', 7)])).toEqual(['c']);
	});
});
