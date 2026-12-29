/**
 * A library file that is matched again moves to another track, or to none. The
 * track it leaves is downloaded only while some file row still points to it.
 *
 * The importer, the routes and the services are real, on a test database and
 * real folders. Only MusicBrainz is stubbed.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq, sql } from 'drizzle-orm';
import { createTestDb, destroyTestDb, clearTestDb } from '../../../test/db-helper.js';
import { callHandler } from '../../../test/api-helper.js';
import {
	albums,
	artists,
	mediaItems,
	musicPlaylistItems,
	musicPlayState,
	rootFolders,
	trackFiles,
	tracks
} from '#lib/server/db/schema.js';

const testDb = createTestDb();
const guard = vi.hoisted(() => ({ library: '' }));

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	},
	get sqlite() {
		return testDb.sqlite;
	},
	initializeDatabase: vi.fn().mockResolvedValue(undefined)
}));

// The guard caches the root folders, and every test here has new ones. It also
// refuses the temporary directory, where the download of these tests is.
vi.mock('#lib/server/filesystem/path-guard.js', async (importOriginal) => ({
	...(await importOriginal<object>()),
	isPathAllowed: async () => true,
	isPathInsideManagedRoot: async (path: string) => path.startsWith(guard.library)
}));

const { musicImportService } = await import('./MusicImportService.js');
const { musicAlbumService } = await import('./MusicAlbumService.js');
const { musicTrackService } = await import('./MusicTrackService.js');
const { musicBrainz } = await import('./musicbrainz.js');
const { trackAvailability, trackProgress } = await import('#lib/components/music/music-card.js');
const wizard = await import('../../../routes/api/library/import/execute/+server.js');
const albumImport = await import('../../../routes/api/music/albums/[id]/import/+server.js');
const musicFile = await import('../../../routes/api/music/files/[id]/+server.js');

/** One second of silence with a RIFF INFO list holding a title and a track number. */
function wavBytes(title: string, track: number): Buffer {
	const dataSize = 44100 * 2;
	const audio = Buffer.alloc(44 + dataSize);
	audio.write('RIFF', 0);
	audio.write('WAVE', 8);
	audio.write('fmt ', 12);
	audio.writeUInt32LE(16, 16);
	audio.writeUInt16LE(1, 20);
	audio.writeUInt16LE(1, 22);
	audio.writeUInt32LE(44100, 24);
	audio.writeUInt32LE(88200, 28);
	audio.writeUInt16LE(2, 32);
	audio.writeUInt16LE(16, 34);
	audio.write('data', 36);
	audio.writeUInt32LE(dataSize, 40);
	const chunk = (id: string, value: string) => {
		const data = Buffer.from(`${value}\0`.padEnd(2 * Math.ceil((value.length + 1) / 2), '\0'));
		const header = Buffer.alloc(8);
		header.write(id);
		header.writeUInt32LE(data.length, 4);
		return Buffer.concat([header, data]);
	};
	const info = Buffer.concat([
		Buffer.from('INFO'),
		chunk('INAM', title),
		chunk('ITRK', String(track))
	]);
	const header = Buffer.alloc(8);
	header.write('LIST');
	header.writeUInt32LE(info.length, 4);
	const buffer = Buffer.concat([audio, header, info]);
	buffer.writeUInt32LE(buffer.length - 8, 4);
	return buffer;
}

const SECOND = '02 - Glass Harbour.wav';

let baseDir: string;
let albumFolder: string;
/** A download outside the library that holds the second file under the same name. */
let download: string;

beforeEach(async () => {
	clearTestDb(testDb);
	baseDir = await mkdtemp(join(tmpdir(), 'cinephage-relink-'));
	guard.library = join(baseDir, 'library');
	albumFolder = join(guard.library, 'Example Artist', 'Glass Harbour');
	download = join(baseDir, 'download');
	await mkdir(albumFolder, { recursive: true });
	await mkdir(download);
	await writeFile(join(albumFolder, '01 - Opening Bell.wav'), wavBytes('Opening Bell', 1));
	await writeFile(join(albumFolder, SECOND), wavBytes('Glass Harbour', 2));
	await writeFile(join(download, SECOND), wavBytes('Glass Harbour', 2));
	testDb.db
		.insert(rootFolders)
		.values({ id: 'root-1', name: 'Music', path: guard.library, mediaType: 'music' })
		.run();
	testDb.db.insert(artists).values({ id: 'artist-1', name: 'Example Artist' }).run();
	insertAlbum('album-1', 'item-1');
	for (const [number, title] of [
		[1, 'Opening Bell'],
		[2, 'Paper Boats'],
		[3, 'Glass Harbour']
	] as const) {
		testDb.db
			.insert(tracks)
			.values({
				id: `track-${number}`,
				albumId: 'album-1',
				title,
				discNumber: 1,
				trackNumber: number,
				position: number
			})
			.run();
	}
});

afterEach(async () => {
	vi.restoreAllMocks();
	await rm(baseDir, { recursive: true, force: true });
});

afterAll(() => destroyTestDb(testDb));

function insertAlbum(id: string, mediaItemId: string) {
	testDb.db.insert(mediaItems).values({ id: mediaItemId, kind: 'album', title: 'Example' }).run();
	testDb.db
		.insert(albums)
		.values({
			id,
			mediaItemId,
			artistId: 'artist-1',
			title: `Glass Harbour ${id}`,
			rootFolderId: 'root-1',
			mbid: `group-${id}`,
			trackCount: 3
		})
		.run();
}

const flags = () =>
	musicAlbumService.getAlbum('album-1')!.tracks.map((track) => Boolean(track.hasFile));

const links = () =>
	Object.fromEntries(
		testDb.db
			.select()
			.from(trackFiles)
			.where(eq(trackFiles.albumId, 'album-1'))
			.all()
			.map((row) => [row.relativePath, row.trackId])
	);

const missing = () =>
	musicTrackService
		.listTracksPage({ file: 'missing' })
		.rows.map((row) => row.title)
		.sort();

/** What the album page shows: each track's state and the count above them. */
function page() {
	const album = musicAlbumService.getAlbum('album-1')!;
	const progress = trackProgress(album)!;
	return {
		states: album.tracks.map((track) => trackAvailability(track)),
		count: `${progress.fileTrackCount}/${progress.trackCount}`
	};
}

const adopt = () => musicImportService.adoptFolder('album-1', albumFolder);

async function pickInWizard(trackId: string | null) {
	const body = {
		mediaType: 'music',
		musicId: { kind: 'album', id: 'album-1' },
		sourcePath: download,
		selectedFilePath: join(download, SECOND),
		importTarget: 'existing',
		importMode: 'copy',
		trackIdOverride: trackId
	};
	const { status } = await callHandler(wizard.POST, 'POST', body, { auth: 'admin' });
	expect(status).toBe(200);
}

async function importAlbumFolder(path = albumFolder) {
	const { status } = await callHandler(
		albumImport.POST,
		'POST',
		{ path },
		{ auth: 'admin', params: { id: 'album-1' } }
	);
	expect(status).toBe(201);
}

async function takeAway(relativePath: string, unmatch: boolean) {
	const row = testDb.db
		.select()
		.from(trackFiles)
		.where(eq(trackFiles.relativePath, relativePath))
		.get()!;
	const { status } = await callHandler(musicFile.DELETE, 'DELETE', undefined, {
		auth: 'admin',
		params: { id: row.id },
		url: `http://localhost/api/music/files/${row.id}${unmatch ? '?unmatch=true' : ''}`
	});
	expect(status).toBe(200);
}

function addShortcutRow(trackId: string) {
	testDb.db
		.insert(trackFiles)
		.values({ albumId: 'album-1', trackId, relativePath: '02 - Paper Boats.strm', sizeBytes: 1 })
		.run();
}

describe('a library file matched to another track', () => {
	beforeEach(adopt);

	it('leaves the old track missing when another track is picked in the wizard', async () => {
		await pickInWizard('track-3');

		expect(links()[SECOND]).toBe('track-3');
		expect(flags()).toEqual([true, false, true]);
		expect(page()).toEqual({ states: ['downloaded', 'missing', 'downloaded'], count: '2/3' });
		expect(missing()).toEqual(['Paper Boats']);
	});

	it('leaves the old track missing when no track is picked in the wizard', async () => {
		await pickInWizard(null);

		expect(links()[SECOND]).toBeNull();
		expect(flags()).toEqual([true, false, false]);
		expect(page()).toEqual({ states: ['downloaded', 'missing', 'missing'], count: '1/3' });
		expect(missing()).toEqual(['Glass Harbour', 'Paper Boats']);
		expect(musicAlbumService.getAlbum('album-1')!.hasFile).toBe(true);
	});

	it('leaves the old track missing after a corrected track number is imported', async () => {
		await writeFile(join(albumFolder, SECOND), wavBytes('Glass Harbour', 3));
		await importAlbumFolder();

		expect(links()[SECOND]).toBe('track-3');
		expect(flags()).toEqual([true, false, true]);
		expect(page()).toEqual({ states: ['downloaded', 'missing', 'downloaded'], count: '2/3' });
		expect(missing()).toEqual(['Paper Boats']);
	});

	it('leaves every old track missing when one import moves several files', async () => {
		await writeFile(join(albumFolder, '01 - Opening Bell.wav'), wavBytes('First Take', 8));
		await writeFile(join(albumFolder, SECOND), wavBytes('Second Take', 9));

		await importAlbumFolder();

		expect(flags()).toEqual([false, false, false]);
	});

	it('reads the old link under the name the file gets in the library', async () => {
		const source = join(baseDir, 'renamed');
		await mkdir(source);
		await writeFile(join(source, 'Take.wav'), wavBytes('Glass Harbour', 3));
		const planned = await musicImportService.importFolder('album-1', source, { dryRun: true });
		const name = planned.importedFiles[0].relativePath;
		await rm(join(albumFolder, SECOND));
		testDb.db.delete(trackFiles).where(eq(trackFiles.relativePath, SECOND)).run();
		await writeFile(join(albumFolder, name), wavBytes('Glass Harbour', 2));
		await adopt();
		expect(links()[name]).toBe('track-2');

		await importAlbumFolder(source);

		expect(name).not.toBe('Take.wav');
		expect(links()[name]).toBe('track-3');
		expect(flags()).toEqual([true, false, true]);
	});

	it('leaves the old track missing when the import removes its shortcut', async () => {
		addShortcutRow('track-2');
		await writeFile(join(albumFolder, '02 - Paper Boats.strm'), 'http://localhost/stream');

		await pickInWizard('track-3');

		expect(links()).not.toHaveProperty(['02 - Paper Boats.strm']);
		expect(flags()).toEqual([true, false, true]);
	});

	it('reads the old link from the file of this album, not one of the same name', async () => {
		insertAlbum('album-2', 'item-2');
		const [own] = testDb.db
			.select()
			.from(trackFiles)
			.where(eq(trackFiles.relativePath, SECOND))
			.all();
		testDb.db.delete(trackFiles).where(eq(trackFiles.id, own.id)).run();
		testDb.db
			.insert(trackFiles)
			.values({ albumId: 'album-2', relativePath: SECOND, sizeBytes: 1 })
			.run();
		testDb.db.insert(trackFiles).values(own).run();

		await pickInWizard('track-3');

		expect(flags()).toEqual([true, false, true]);
	});

	it('keeps the old track downloaded while it has a second file (control)', async () => {
		const other = join(albumFolder, 'Paper Boats.wav');
		await writeFile(other, wavBytes('Paper Boats', 2));
		await musicImportService.adoptFile('album-1', other, {
			track: { discNumber: 1, trackNumber: 2 }
		});

		await pickInWizard('track-3');

		expect(flags()).toEqual([true, true, true]);
	});

	it.each([true, false])(
		'leaves the flag at %s on a track that keeps a shortcut (control)',
		async (flag) => {
			addShortcutRow('track-2');
			testDb.db.update(tracks).set({ hasFile: flag }).where(eq(tracks.id, 'track-2')).run();

			await pickInWizard('track-3');

			expect(flags()).toEqual([true, flag, true]);
		}
	);

	it('writes only the flags of the tracks whose files it matched (control)', async () => {
		testDb.db.delete(trackFiles).where(eq(trackFiles.trackId, 'track-1')).run();

		await pickInWizard('track-3');

		expect(flags()[0]).toBe(true);
	});
});

describe('tracks marked as downloaded', () => {
	it('are exactly the matched ones after a folder is adopted (control)', async () => {
		await adopt();
		await adopt();

		expect(flags()).toEqual([true, true, false]);
	});

	it('are exactly the matched ones after a folder is imported (control)', async () => {
		await importAlbumFolder();

		expect(flags()).toEqual([true, true, false]);
	});

	it.each([
		['unmatched', true],
		['deleted', false]
	])('no longer include one whose file is %s (control)', async (_, unmatch) => {
		await adopt();

		await takeAway(SECOND, unmatch);

		expect(flags()).toEqual([true, false, false]);
	});
});

describe('a track with no file and nothing at its number in the next edition', () => {
	beforeEach(async () => {
		await adopt();
		testDb.db.run(
			sql`insert into user (id, name, email, emailVerified, createdAt, updatedAt) values ('user-1', 'Example', 'user@example.com', 0, 0, 0)`
		);
		testDb.db.run(
			sql`insert into music_playlists (id, owner_user_id, name, created_at, updated_at) values ('list-1', 'user-1', 'Example', '2026-01-01', '2026-01-01')`
		);
		testDb.db
			.insert(musicPlaylistItems)
			.values({ playlistId: 'list-1', position: 1, trackId: 'track-2', addedAt: '2026-01-01' })
			.run();
		testDb.db
			.insert(musicPlayState)
			.values({ userId: 'user-1', trackId: 'track-2', playCount: 7, lastPlayedAt: '2026-01-01' })
			.run();
	});

	afterEach(() => {
		testDb.db.run(sql`delete from user where id = 'user-1'`);
	});

	async function refreshWithNothingAtTrackTwo() {
		const release = {
			mbid: 'release-1',
			tracks: [
				{ title: 'Opening Bell', discNumber: 1, trackNumber: 1, position: 1 },
				{ title: 'Glass Harbour', discNumber: 1, trackNumber: 3, position: 2 }
			]
		};
		vi.spyOn(musicBrainz, 'getReleaseGroupWithReleases').mockResolvedValue({
			group: {
				mbid: 'group-album-1',
				title: 'Glass Harbour',
				artist: { mbid: 'artist-mbid', name: 'Example Artist' },
				secondaryTypes: []
			},
			releases: [{ mbid: 'release-1' }]
		} as never);
		vi.spyOn(musicBrainz, 'getRelease').mockResolvedValue(release as never);
		await musicAlbumService.refreshAlbum('album-1');
	}

	function expectSecondTrackGone() {
		expect(musicAlbumService.getAlbum('album-1')!.tracks.map((track) => track.id)).toEqual([
			'track-1',
			'track-3'
		]);
		expect(testDb.db.select().from(musicPlaylistItems).all()).toEqual([]);
		expect(testDb.db.select().from(musicPlayState).all()).toEqual([]);
	}

	// The same as after unmatching its file: a track without a file stays only if
	// the next track list has one at its disc and track number.
	it('is removed by a refresh once its file belongs to another track', async () => {
		await pickInWizard('track-3');

		await refreshWithNothingAtTrackTwo();

		expectSecondTrackGone();
	});

	it('is removed by a refresh once its file is unmatched (control)', async () => {
		await takeAway(SECOND, true);

		await refreshWithNothingAtTrackTwo();

		expectSecondTrackGone();
	});
});
