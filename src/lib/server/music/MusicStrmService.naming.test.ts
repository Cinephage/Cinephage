import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as schema from '#lib/server/db/schema.js';
import {
	createTestDb,
	clearTestDb,
	destroyTestDb,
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
vi.mock('#lib/server/streaming/index.js', () => ({
	getStreamingBaseUrl: async () => 'http://cinephage.test'
}));
vi.mock('#lib/server/auth/index.js', () => ({
	getOwnerStreamingApiKey: async () => 'key'
}));
vi.mock('./presentation/album-assets.js', async (importOriginal) => ({
	...(await importOriginal<object>()),
	writeAlbumAssets: async () => ({ art: false, nfo: false })
}));

import { musicStrmService } from './MusicStrmService.js';
import { musicRenameService } from './MusicRenameService.js';

const root = mkdtempSync(join(tmpdir(), 'cp-strm-naming-'));
const folder = join(root, 'Artist', 'Album');

describe('.strm shortcut naming', () => {
	beforeEach(() => {
		clearTestDb(testDb);
		rmSync(folder, { recursive: true, force: true });
		testDb.db.insert(schema.mediaItems).values({ id: 'mi', kind: 'album', title: 'Album' }).run();
		testDb.db.insert(schema.artists).values({ id: 'ar', name: 'Artist' }).run();
		testDb.db
			.insert(schema.rootFolders)
			.values({ id: 'rf', name: 'Music', path: root, mediaType: 'music' })
			.run();
		testDb.db
			.insert(schema.albums)
			.values({
				id: 'al',
				mediaItemId: 'mi',
				artistId: 'ar',
				title: 'Album',
				rootFolderId: 'rf',
				path: folder,
				streamSource: 'cinephage-stream'
			})
			.run();
		testDb.db
			.insert(schema.tracks)
			.values({ id: 't1', albumId: 'al', title: 'One', trackNumber: 1, position: 1 })
			.run();
	});

	afterAll(() => {
		rmSync(root, { recursive: true, force: true });
		destroyTestDb(testDb);
	});

	const shortcuts = () => readdirSync(folder).filter((name) => name.endsWith('.strm'));

	it('names a new shortcut from the track format', async () => {
		await musicStrmService.writeAlbumShortcuts('al', { format: 'AAC' });

		expect(shortcuts()).toEqual(['01 - One.strm']);
	});

	it('keeps an existing shortcut, then follows it through a rename', async () => {
		// A shortcut written under the old fixed name, not indexed yet.
		mkdirSync(folder, { recursive: true });
		writeFileSync(join(folder, '01 One.strm'), 'old');
		await musicStrmService.writeAlbumShortcuts('al', { format: 'AAC' });
		expect(shortcuts()).toEqual(['01 One.strm']);

		const [item] = musicRenameService.previewAlbum('al').willChange;
		await musicRenameService.executeRenames([item.fileId]);

		expect(existsSync(join(folder, '01 - One.strm'))).toBe(true);
		expect(await musicStrmService.repairAlbumShortcuts('al')).toBe(0);
		await musicStrmService.writeAlbumShortcuts('al', { format: 'AAC' });
		expect(shortcuts()).toEqual(['01 - One.strm']);
	});

	it('previews a whole artist and refuses files two album entries share', async () => {
		mkdirSync(folder, { recursive: true });
		writeFileSync(join(folder, '01 One.strm'), 'old');
		await musicStrmService.writeAlbumShortcuts('al', { format: 'AAC' });
		expect(musicRenameService.previewArtist('ar').totalWillChange).toBe(1);

		testDb.db.insert(schema.mediaItems).values({ id: 'mi2', kind: 'album', title: 'Album' }).run();
		testDb.db
			.insert(schema.albums)
			.values({ id: 'al2', mediaItemId: 'mi2', artistId: 'ar', title: 'Album', path: folder })
			.run();
		testDb.db
			.insert(schema.trackFiles)
			.values({ albumId: 'al2', relativePath: '01 One.strm' })
			.run();

		const preview = musicRenameService.previewArtist('ar');
		expect(preview.totalWillChange).toBe(0);
		expect(preview.totalErrors).toBe(2);
	});
});
