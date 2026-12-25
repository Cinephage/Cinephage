import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';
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
	recordMusicImportFailure,
	resolveMusicImportFailures,
	recordMusicRenameFailure,
	recordRejectedMusicReleases
} = await import('./music-reports.js');

const source = { title: 'Artist - Album FLAC', downloadClientId: null };
const imports = () => testDb.db.select().from(schema.importFailures).all();

beforeEach(() => clearTestDb(testDb));
afterAll(() => destroyTestDb(testDb));

describe('music import failures', () => {
	it('updates the open record on a repeat attempt, and resolves it on success', () => {
		recordMusicImportFailure(source, '/downloads/a', new Error('No audio files found'));
		recordMusicImportFailure(source, '/downloads/a', new Error('Not a folder: /downloads/a'));

		expect(imports()).toHaveLength(1);
		expect(imports()[0]).toMatchObject({
			attemptCount: 2,
			failureStage: 'path_resolution',
			status: 'failed'
		});

		resolveMusicImportFailures(source);
		expect(imports()[0]?.status).toBe('resolved');
	});
});

describe('rejected music releases', () => {
	it('names the album to grab for, and lists a release only once', () => {
		testDb.db
			.insert(schema.mediaItems)
			.values({ id: 'mi', kind: 'album', title: 'Discovery', year: 2001 })
			.run();
		testDb.db.insert(schema.artists).values({ id: 'ar', name: 'Daft Punk' }).run();
		testDb.db
			.insert(schema.albums)
			.values({ id: 'al', mediaItemId: 'mi', artistId: 'ar', title: 'Discovery' })
			.run();
		const candidate = {
			title: 'Daft Punk - Discovery MP3',
			guid: 'g1',
			indexerName: 'Indexer',
			protocol: 'torrent',
			size: 10,
			reasons: ['MP3 is not allowed']
		} as unknown as Parameters<typeof recordRejectedMusicReleases>[1][number];

		recordRejectedMusicReleases('al', [candidate]);
		recordRejectedMusicReleases('al', [candidate]);

		const rows = testDb.db.select().from(schema.rejectedReleases).all();
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({
			albumId: 'al',
			mediaType: 'music',
			mediaTitle: 'Daft Punk - Discovery',
			ruleFired: 'MP3 is not allowed'
		});
	});
});

describe('music renaming failures', () => {
	it('records the track with a reason the report understands', () => {
		recordMusicRenameFailure({
			fileId: 'f1',
			sourcePath: '/music/a.flac',
			intendedPath: '/music/b.flac',
			error: 'Target file already exists'
		});

		expect(testDb.db.select().from(schema.renamingFailures).get()).toMatchObject({
			fileType: 'track',
			reason: 'collision'
		});
	});
});
