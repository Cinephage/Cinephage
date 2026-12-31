import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { eq } from 'drizzle-orm';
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

// Nothing in this suite should reach the network: a folder it cannot identify
// is a legitimate scan result, and the reconciliation under test runs first.
vi.mock('./musicbrainz.js', () => ({
	musicBrainz: {
		searchReleaseGroups: vi.fn(async () => []),
		searchArtists: vi.fn(async () => []),
		getReleaseGroupReleases: vi.fn(async () => []),
		getRelease: vi.fn(async () => {
			throw new Error('offline');
		})
	},
	pickPrimaryRelease: vi.fn(() => null)
}));

// The unmatched-folder suggestion builder's catalog fallback is Deezer-backed
// (`searchCatalogAlbum` in `library-match.js`), not MusicBrainz - stub it the
// same no-network way.
vi.mock('#lib/server/catalog/deezerSearch.js', async () => {
	const actual = await vi.importActual<typeof import('#lib/server/catalog/deezerSearch.js')>(
		'#lib/server/catalog/deezerSearch.js'
	);
	return {
		...actual,
		searchMusic: vi.fn(async () => [])
	};
});

vi.mock('./deezerCatalogAlbum.js', () => ({
	catalogAlbum: vi.fn(async () => ({
		album: { sourceId: '42', title: 'Night Drive', year: 2020 },
		artist: { name: 'Test Band' },
		tracks: [
			{ title: 'Opening', discNumber: 1, trackNumber: 1, position: 1, duration: 1 },
			{ title: 'Closing', discNumber: 1, trackNumber: 2, position: 2, duration: 1 }
		]
	}))
}));

const { searchMusic } = await import('#lib/server/catalog/deezerSearch.js');
const { musicFileService } = await import('./MusicFileService.js');
const { musicImportService } = await import('./MusicImportService.js');
const { musicBrainz } = await import('./musicbrainz.js');
const { acceptMusicMatch } = await import('./unmatched-music-linker.js');
const { scanMusicRootFolder, isDuplicateAdoption } = await import('./MusicDiskScan.js');

const ROOT_ID = 'rf-music-reconcile';

afterAll(() => destroyTestDb(testDb));

/** One second of silence with a valid WAV header: enough for the audio walk. */
function wavBytes(): Buffer {
	const sampleRate = 44100;
	const channels = 1;
	const bitsPerSample = 16;
	const dataSize = sampleRate * channels * (bitsPerSample / 8);
	const buffer = Buffer.alloc(44 + dataSize);
	buffer.write('RIFF', 0);
	buffer.writeUInt32LE(36 + dataSize, 4);
	buffer.write('WAVE', 8);
	buffer.write('fmt ', 12);
	buffer.writeUInt32LE(16, 16);
	buffer.writeUInt16LE(1, 20);
	buffer.writeUInt16LE(channels, 22);
	buffer.writeUInt32LE(sampleRate, 24);
	buffer.writeUInt32LE((sampleRate * channels * bitsPerSample) / 8, 28);
	buffer.writeUInt16LE((channels * bitsPerSample) / 8, 32);
	buffer.writeUInt16LE(bitsPerSample, 34);
	buffer.write('data', 36);
	buffer.writeUInt32LE(dataSize, 40);
	return buffer;
}

describe('MusicDiskScan reconciliation', () => {
	let root: string;

	beforeEach(async () => {
		clearTestDb(testDb);
		testDb.db
			.insert(schema.rootFolders)
			.values({ id: ROOT_ID, name: 'Music', path: '/music', mediaType: 'music' })
			.onConflictDoNothing()
			.run();
		testDb.db
			.insert(schema.libraries)
			.values({
				id: 'lib-music-reconcile',
				name: 'Music',
				slug: 'music-reconcile',
				mediaType: 'music'
			})
			.onConflictDoNothing()
			.run();
		testDb.db
			.insert(schema.mediaItems)
			.values({ id: 'mi-reconcile', kind: 'album', title: 'Gone Album', year: 2020 })
			.onConflictDoNothing()
			.run();
		testDb.db
			.insert(schema.artists)
			.values({ id: 'ar-reconcile', name: 'Test Artist', monitored: true })
			.onConflictDoNothing()
			.run();

		root = await fs.mkdtemp(path.join(os.tmpdir(), 'cine-scan-'));
		// The walk must find audio, otherwise reconciliation is skipped by design.
		await fs.mkdir(path.join(root, 'Other'), { recursive: true });
		await fs.writeFile(path.join(root, 'Other', '01 - Unknown.wav'), wavBytes());
	});

	afterEach(async () => {
		await fs.rm(root, { recursive: true, force: true });
	});

	it('drops a row whose file is gone and clears both has_file flags', async () => {
		const albumPath = path.join(root, 'Gone Album');
		await fs.mkdir(albumPath, { recursive: true });
		// The row points at a file that is not there: a deletion outside Cinephage.
		testDb.db
			.insert(schema.albums)
			.values({
				id: 'al-reconcile',
				mediaItemId: 'mi-reconcile',
				artistId: 'ar-reconcile',
				title: 'Gone Album',
				year: 2020,
				path: albumPath,
				rootFolderId: ROOT_ID,
				libraryId: 'lib-music-reconcile',
				hasFile: true
			})
			.run();
		testDb.db
			.insert(schema.tracks)
			.values({
				id: 'tr-reconcile',
				albumId: 'al-reconcile',
				title: 'Gone',
				discNumber: 1,
				trackNumber: 1,
				position: 1,
				hasFile: true
			})
			.run();
		testDb.db
			.insert(schema.trackFiles)
			.values({
				id: 'tf-reconcile',
				albumId: 'al-reconcile',
				trackId: 'tr-reconcile',
				relativePath: '01 - Gone.wav',
				format: 'WAV',
				sizeBytes: 1024
			})
			.run();

		const summary = await scanMusicRootFolder({
			rootFolderId: ROOT_ID,
			rootPath: root,
			libraryId: 'lib-music-reconcile'
		});

		expect(summary.filesRemoved).toBe(1);
		expect(summary.albumsCleared).toBe(1);
		expect(
			testDb.db
				.select()
				.from(schema.trackFiles)
				.where(eq(schema.trackFiles.id, 'tf-reconcile'))
				.all()
		).toHaveLength(0);
		expect(
			testDb.db.select().from(schema.albums).where(eq(schema.albums.id, 'al-reconcile')).get()
				?.hasFile
		).toBe(false);
		expect(
			testDb.db.select().from(schema.tracks).where(eq(schema.tracks.id, 'tr-reconcile')).get()
				?.hasFile
		).toBe(false);
	});

	it('leaves a row alone while its file is still on disk', async () => {
		const albumPath = path.join(root, 'Here Album');
		await fs.mkdir(albumPath, { recursive: true });
		await fs.writeFile(path.join(albumPath, '01 - Here.wav'), wavBytes());
		testDb.db
			.insert(schema.albums)
			.values({
				id: 'al-here',
				mediaItemId: 'mi-reconcile',
				artistId: 'ar-reconcile',
				title: 'Here Album',
				year: 2020,
				path: albumPath,
				rootFolderId: ROOT_ID,
				libraryId: 'lib-music-reconcile',
				hasFile: true
			})
			.run();
		testDb.db
			.insert(schema.trackFiles)
			.values({
				id: 'tf-here',
				albumId: 'al-here',
				relativePath: '01 - Here.wav',
				format: 'WAV',
				sizeBytes: 1024
			})
			.run();

		const summary = await scanMusicRootFolder({
			rootFolderId: ROOT_ID,
			rootPath: root,
			libraryId: 'lib-music-reconcile'
		});

		expect(summary.filesRemoved).toBe(0);
		expect(
			testDb.db.select().from(schema.trackFiles).where(eq(schema.trackFiles.id, 'tf-here')).all()
		).toHaveLength(1);
	});

	it('skips reconciliation when the walk found no audio at all', async () => {
		const albumPath = path.join(root, 'Empty Album');
		await fs.mkdir(albumPath, { recursive: true });
		testDb.db
			.insert(schema.albums)
			.values({
				id: 'al-empty',
				mediaItemId: 'mi-reconcile',
				artistId: 'ar-reconcile',
				title: 'Empty Album',
				year: 2020,
				path: albumPath,
				rootFolderId: ROOT_ID,
				libraryId: 'lib-music-reconcile',
				hasFile: true
			})
			.run();
		testDb.db
			.insert(schema.trackFiles)
			.values({
				id: 'tf-empty',
				albumId: 'al-empty',
				relativePath: '01 - Gone.wav',
				format: 'WAV',
				sizeBytes: 1024
			})
			.run();
		// Remove the only audio the walk could find.
		await fs.rm(path.join(root, 'Other'), { recursive: true, force: true });

		const summary = await scanMusicRootFolder({
			rootFolderId: ROOT_ID,
			rootPath: root,
			libraryId: 'lib-music-reconcile'
		});

		expect(summary.filesRemoved).toBe(0);
		expect(
			testDb.db.select().from(schema.trackFiles).where(eq(schema.trackFiles.id, 'tf-empty')).all()
		).toHaveLength(1);
	});
});

describe('isDuplicateAdoption', () => {
	it('never flags the album it just created', () => {
		expect(isDuplicateAdoption(true, { path: '/music/A', hasFile: true }, '/music/B')).toBe(false);
	});

	it('flags a second folder for an album the library already holds', () => {
		expect(isDuplicateAdoption(false, { path: '/music/A', hasFile: true }, '/music/B')).toBe(true);
	});

	it('allows re-adoption when the album points at the same folder', () => {
		expect(isDuplicateAdoption(false, { path: '/music/A', hasFile: true }, '/music/A')).toBe(false);
	});

	it('allows adoption when the album has no files left', () => {
		expect(isDuplicateAdoption(false, { path: '/music/A', hasFile: false }, '/music/B')).toBe(
			false
		);
	});

	it('allows the first adoption when the album has no path yet', () => {
		expect(isDuplicateAdoption(false, { path: null, hasFile: false }, '/music/B')).toBe(false);
	});
});

describe('MusicDiskScan matching', () => {
	const LIBRARY_ID = 'lib-music-match';
	let root: string;
	let albumFolder: string;
	let audioFile: string;

	const scan = () =>
		scanMusicRootFolder({ rootFolderId: ROOT_ID, rootPath: root, libraryId: LIBRARY_ID });

	beforeEach(async () => {
		clearTestDb(testDb);
		root = await fs.mkdtemp(path.join(os.tmpdir(), 'cine-match-'));
		albumFolder = path.join(root, 'Test Band', 'Night Drive (2020)');
		audioFile = path.join(albumFolder, '01 - Opening.wav');
		await fs.mkdir(albumFolder, { recursive: true });
		await fs.writeFile(audioFile, wavBytes());
		// clearTestDb keeps these two tables.
		testDb.db.delete(schema.libraries).where(eq(schema.libraries.id, LIBRARY_ID)).run();
		testDb.db.delete(schema.rootFolders).where(eq(schema.rootFolders.id, ROOT_ID)).run();
		testDb.db
			.insert(schema.rootFolders)
			.values({ id: ROOT_ID, name: 'Music', path: root, mediaType: 'music' })
			.run();
		testDb.db
			.insert(schema.libraries)
			.values({ id: LIBRARY_ID, name: 'Music', slug: 'music-match', mediaType: 'music' })
			.run();
	});

	afterEach(async () => {
		await fs.rm(root, { recursive: true, force: true });
		vi.mocked(searchMusic).mockReset().mockResolvedValue([]);
	});

	const deezerHit = (artist: string) =>
		[
			{
				musicKind: 'album',
				id: 42,
				deezerId: 42,
				title: 'Night Drive',
				subtitle: artist,
				year: 2020
			}
		] as unknown as Awaited<ReturnType<typeof searchMusic>>;

	it('adopts a confident Deezer match in place', async () => {
		vi.mocked(searchMusic).mockResolvedValue(deezerHit('Test Band'));

		const summary = await scan();

		expect(summary.imported).toBe(1);
		expect(testDb.db.select().from(schema.albums).get()?.path).toBe(albumFolder);
		expect(testDb.db.select().from(schema.unmatchedFiles).all()).toHaveLength(0);
	});

	it('leaves a doubtful match for a person, and accepting it keeps the files where they are', async () => {
		vi.mocked(searchMusic).mockResolvedValue(deezerHit('Someone Else'));

		const summary = await scan();
		expect(summary.unmatched).toBe(1);
		const row = testDb.db.select().from(schema.unmatchedFiles).get()!;
		expect(row.suggestedMatches).toHaveLength(1);

		await acceptMusicMatch(
			row.id,
			{ kind: 'newAlbum', deezerAlbumId: '42', artistName: 'Test Band' },
			{ libraryId: LIBRARY_ID }
		);

		const album = testDb.db.select().from(schema.albums).get();
		expect(album?.path).toBe(albumFolder);
		expect(album?.rootFolderId).toBe(ROOT_ID);
		await expect(fs.stat(audioFile)).resolves.toBeTruthy();
		expect(testDb.db.select().from(schema.unmatchedFiles).all()).toHaveLength(0);
		expect((await scan()).skipped).toBe(1);
	});

	it.each(['track', 'album', 'artist'])(
		'lists an unmatched %s until a match or a scan links it again',
		async (kind) => {
			vi.mocked(searchMusic).mockResolvedValue(deezerHit('Test Band'));
			await scan();
			const album = testDb.db.select().from(schema.albums).get()!;
			const file = testDb.db.select().from(schema.trackFiles).get()!;
			const release = () => {
				if (kind === 'track') musicFileService.releaseFile(file.id);
				else if (kind === 'album') musicFileService.releaseAlbumFiles(album.id);
				else musicFileService.releaseArtistFiles(album.artistId);
			};

			release();
			await expect(fs.stat(audioFile)).resolves.toBeTruthy();
			expect(testDb.db.select().from(schema.trackFiles).all()).toHaveLength(0);
			await scan();
			expect(testDb.db.select().from(schema.trackFiles).all()).toHaveLength(1);
			expect(testDb.db.select().from(schema.unmatchedFiles).all()).toHaveLength(0);

			const again = testDb.db.select().from(schema.trackFiles).get()!;
			file.id = again.id;
			release();
			const row = testDb.db.select().from(schema.unmatchedFiles).get()!;
			expect(row.path).toBe(audioFile);

			await acceptMusicMatch(row.id, { kind: 'album', id: album.id }, { libraryId: LIBRARY_ID });

			expect(testDb.db.select().from(schema.trackFiles).all()).toHaveLength(1);
			expect(testDb.db.select().from(schema.albums).get()?.path).toBe(albumFolder);
			expect(testDb.db.select().from(schema.unmatchedFiles).all()).toHaveLength(0);
		}
	);

	it('lists a folder per file and relinks a released track on the next scan', async () => {
		vi.mocked(searchMusic).mockResolvedValue(deezerHit('Someone Else'));
		const second = path.join(albumFolder, '02 - Closing.wav');
		await fs.writeFile(second, wavBytes());
		await scan();
		const rows = testDb.db.select().from(schema.unmatchedFiles).all();
		expect(rows.map((row) => row.path).sort()).toEqual([audioFile, second]);

		vi.mocked(searchMusic).mockResolvedValue(deezerHit('Test Band'));
		const first = rows.find((row) => row.path === audioFile)!;
		await acceptMusicMatch(
			first.id,
			{ kind: 'newAlbum', deezerAlbumId: '42', artistName: 'Test Band' },
			{ libraryId: LIBRARY_ID }
		);
		musicFileService.releaseFile(testDb.db.select().from(schema.trackFiles).get()!.id);
		await scan();

		const linked = testDb.db.select().from(schema.trackFiles).all();
		expect(linked.map((file) => file.relativePath).sort()).toEqual([
			'01 - Opening.wav',
			'02 - Closing.wav'
		]);
		expect(testDb.db.select().from(schema.unmatchedFiles).all()).toHaveLength(0);
	});

	it('matches a file to the picked track, moving it into the album folder', async () => {
		vi.mocked(searchMusic).mockResolvedValue(deezerHit('Test Band'));
		await scan();
		const album = testDb.db.select().from(schema.albums).get()!;
		const elsewhere = path.join(root, 'Loose', 'mystery.wav');
		await fs.mkdir(path.dirname(elsewhere), { recursive: true });
		await fs.writeFile(elsewhere, wavBytes());
		testDb.db
			.insert(schema.unmatchedFiles)
			.values({ id: 'um-loose', path: elsewhere, rootFolderId: ROOT_ID, mediaType: 'music' })
			.run();

		await acceptMusicMatch(
			'um-loose',
			{ kind: 'album', id: album.id },
			{ libraryId: LIBRARY_ID, track: { discNumber: 1, trackNumber: 2 } }
		);

		const moved = testDb.db
			.select()
			.from(schema.trackFiles)
			.where(eq(schema.trackFiles.relativePath, 'mystery.wav'))
			.get();
		const track = testDb.db
			.select()
			.from(schema.tracks)
			.where(eq(schema.tracks.id, moved!.trackId!))
			.get();
		expect(track?.title).toBe('Closing');
		await expect(fs.stat(path.join(albumFolder, 'mystery.wav'))).resolves.toBeTruthy();
		await expect(fs.stat(elsewhere)).rejects.toThrow();
	});
});

describe('MusicDiskScan during an import', () => {
	const IMPORT_ROOT = 'rf-music-import';
	let root: string;
	let folder: string;

	const scan = () =>
		scanMusicRootFolder({
			rootFolderId: IMPORT_ROOT,
			rootPath: root,
			libraryId: 'lib-music-import'
		});
	const unmatched = () => testDb.db.select().from(schema.unmatchedFiles).all();
	const scanIssues = () => testDb.db.select().from(schema.musicScanIssues).all();
	/** What an import does last: record the files and clear their entries. */
	const record = () =>
		musicImportService.adoptFolder('al-import', folder, { rootFolderId: IMPORT_ROOT });

	beforeEach(async () => {
		clearTestDb(testDb);
		root = await fs.mkdtemp(path.join(os.tmpdir(), 'cine-scan-import-'));
		folder = path.join(root, 'Test Band', 'Night Drive');
		const db = testDb.db;
		db.insert(schema.rootFolders)
			.values({ id: IMPORT_ROOT, name: 'Imports', path: root, mediaType: 'music' })
			.onConflictDoNothing()
			.run();
		db.insert(schema.libraries)
			.values({ id: 'lib-music-import', name: 'Imports', slug: 'imports', mediaType: 'music' })
			.onConflictDoNothing()
			.run();
		db.insert(schema.mediaItems)
			.values({ id: 'mi-import', kind: 'album', title: 'Night Drive' })
			.onConflictDoNothing()
			.run();
		db.insert(schema.artists)
			.values({ id: 'ar-import', name: 'Test Band' })
			.onConflictDoNothing()
			.run();
		db.insert(schema.albums)
			.values({
				id: 'al-import',
				mediaItemId: 'mi-import',
				artistId: 'ar-import',
				title: 'Night Drive',
				rootFolderId: IMPORT_ROOT,
				libraryId: 'lib-music-import'
			})
			.onConflictDoNothing()
			.run();
		db.insert(schema.tracks)
			.values({
				id: 'tr-import',
				albumId: 'al-import',
				title: 'Opening',
				discNumber: 1,
				trackNumber: 1,
				position: 1
			})
			.onConflictDoNothing()
			.run();
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await fs.rm(root, { recursive: true, force: true });
	});

	async function writeTrack(directory: string) {
		await fs.mkdir(directory, { recursive: true });
		const file = path.join(directory, '01 - Opening.wav');
		await fs.writeFile(file, wavBytes());
		return file;
	}

	it('drops an entry whose file is tracked', async () => {
		const file = await writeTrack(folder);
		await record();
		testDb.db
			.insert(schema.unmatchedFiles)
			.values({ path: file, rootFolderId: IMPORT_ROOT, mediaType: 'music', reason: 'no_match' })
			.run();

		await scan();

		expect(unmatched()).toEqual([]);
	});

	it('does not list files recorded while it was looking the album up', async () => {
		await writeTrack(folder);
		vi.mocked(musicBrainz.searchReleaseGroups).mockImplementationOnce(async () => {
			await record();
			return [];
		});

		const summary = await scan();

		expect(unmatched()).toEqual([]);
		expect(scanIssues()).toEqual([]);
		expect(summary).toMatchObject({ unmatched: 0, skipped: 1 });
	});

	it('leaves a folder alone while an import copies into it', async () => {
		const download = path.join(root, '..', `${path.basename(root)}-download`);
		await writeTrack(download);
		const copyFile = fs.copyFile;
		let during: Awaited<ReturnType<typeof scan>> | undefined;
		vi.spyOn(fs, 'copyFile').mockImplementationOnce(async (source, target, mode) => {
			await copyFile(source, target, mode);
			during = await scan();
		});

		try {
			await musicImportService.importFolder('al-import', download);
		} finally {
			await fs.rm(download, { recursive: true, force: true });
		}

		expect(during).toMatchObject({ filesScanned: 1, imported: 0, unmatched: 0, skipped: 1 });
		expect(unmatched()).toEqual([]);
	});
});
