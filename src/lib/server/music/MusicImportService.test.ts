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

// The guard compares POSIX paths, which a temp folder on Windows does not have.
vi.mock('#lib/server/filesystem/path-guard.js', () => ({
	isPathInsideManagedRoot: async () => true
}));

import { musicImportService } from './MusicImportService.js';

/** One second of silence with a valid WAV header: big enough to count as audio. */
function wavBytes(bitsPerSample = 16): Buffer {
	const sampleRate = 44100;
	const channels = 1;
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

describe('MusicImportService.importFolder', () => {
	let release: string;
	let root: string;

	beforeEach(async () => {
		clearTestDb(testDb);
		testDb.db
			.insert(schema.mediaItems)
			.values({ id: 'mi-imp', kind: 'album', title: 'Import Me', year: 2020 })
			.run();
		testDb.db.insert(schema.artists).values({ id: 'ar-imp', name: 'Test Artist' }).run();
		root = await fs.mkdtemp(path.join(os.tmpdir(), 'cine-import-root-'));
		testDb.db
			.insert(schema.rootFolders)
			.values({ id: 'rf-imp', name: 'Music', path: root, mediaType: 'music' })
			.run();
		testDb.db
			.insert(schema.albums)
			.values({
				id: 'al-imp',
				mediaItemId: 'mi-imp',
				artistId: 'ar-imp',
				title: 'Import Me',
				year: 2020,
				rootFolderId: 'rf-imp',
				hasFile: false
			})
			.run();
		testDb.db
			.insert(schema.tracks)
			.values([
				{
					id: 'ti-1',
					albumId: 'al-imp',
					title: 'One',
					discNumber: 1,
					trackNumber: 1,
					position: 1
				},
				{
					id: 'ti-2',
					albumId: 'al-imp',
					title: 'Two',
					discNumber: 1,
					trackNumber: 2,
					position: 2
				}
			])
			.run();
		release = await fs.mkdtemp(path.join(os.tmpdir(), 'cine-import-src-'));
	});

	afterEach(async () => {
		await fs.rm(release, { recursive: true, force: true });
		await fs.rm(root, { recursive: true, force: true });
	});

	it('lands a release that nests its tracks flat in the album folder', async () => {
		// The scene layout: the payload has a folder named after the album. Copying
		// root-relative paths keeps it, and a media server reads that level as an
		// artist of its own.
		const nested = path.join(release, 'Import Me');
		await fs.mkdir(nested);
		await fs.writeFile(path.join(nested, '01 - One.wav'), wavBytes());
		await fs.writeFile(path.join(nested, '02 - Two.wav'), wavBytes());

		const result = await musicImportService.importFolder('al-imp', release);

		const albumFolder = path.join(root, 'Test Artist', 'Import Me (2020)');
		expect(result.albumPath).toBe(albumFolder);
		expect(result.filesImported).toBe(2);
		expect(result.tracksMatched).toBe(2);
		expect((await fs.readdir(albumFolder)).sort()).toEqual(['01 - One.wav', '02 - Two.wav']);

		const files = testDb.db
			.select()
			.from(schema.trackFiles)
			.where(eq(schema.trackFiles.albumId, 'al-imp'))
			.all();
		expect(files.map((file) => file.relativePath).sort()).toEqual(['01 - One.wav', '02 - Two.wav']);
		expect(files.every((file) => file.trackId !== null)).toBe(true);
	});

	it('forces a file onto the overridden track id instead of its auto-match', async () => {
		const nested = path.join(release, 'Import Me');
		await fs.mkdir(nested);
		await fs.writeFile(path.join(nested, '01 - One.wav'), wavBytes());

		const result = await musicImportService.importFolder('al-imp', release, {
			onlyFilePath: path.join(nested, '01 - One.wav'),
			trackIdOverride: 'ti-2'
		});

		expect(result.importedFiles).toHaveLength(1);
		const file = testDb.db
			.select()
			.from(schema.trackFiles)
			.where(eq(schema.trackFiles.albumId, 'al-imp'))
			.get();
		expect(file?.trackId).toBe('ti-2');

		const track2 = testDb.db
			.select({ hasFile: schema.tracks.hasFile })
			.from(schema.tracks)
			.where(eq(schema.tracks.id, 'ti-2'))
			.get();
		expect(track2?.hasFile).toBe(true);
	});

	it('unlinks a file from any track when trackIdOverride is explicitly null', async () => {
		const nested = path.join(release, 'Import Me');
		await fs.mkdir(nested);
		await fs.writeFile(path.join(nested, '01 - One.wav'), wavBytes());

		await musicImportService.importFolder('al-imp', release, {
			onlyFilePath: path.join(nested, '01 - One.wav'),
			trackIdOverride: null
		});

		const file = testDb.db
			.select()
			.from(schema.trackFiles)
			.where(eq(schema.trackFiles.albumId, 'al-imp'))
			.get();
		expect(file?.trackId).toBeNull();
	});

	it('imports only the named file when onlyFilePath is given, leaving the rest of the folder untouched', async () => {
		const nested = path.join(release, 'Import Me');
		await fs.mkdir(nested);
		await fs.writeFile(path.join(nested, '01 - One.wav'), wavBytes());
		await fs.writeFile(path.join(nested, '02 - Two.wav'), wavBytes());

		const result = await musicImportService.importFolder('al-imp', release, {
			onlyFilePath: path.join(nested, '02 - Two.wav')
		});

		const albumFolder = path.join(root, 'Test Artist', 'Import Me (2020)');
		expect(result.filesImported).toBe(1);
		expect(result.tracksMatched).toBe(1);
		expect(result.importedFiles).toHaveLength(1);
		expect(result.importedFiles[0].relativePath).toBe('02 - Two.wav');
		expect(await fs.readdir(albumFolder)).toEqual(['02 - Two.wav']);

		const files = testDb.db
			.select()
			.from(schema.trackFiles)
			.where(eq(schema.trackFiles.albumId, 'al-imp'))
			.all();
		expect(files.map((file) => file.relativePath)).toEqual(['02 - Two.wav']);
	});

	it.each(['copy', 'move'] as const)(
		'renames a picked file from the track format (%s)',
		async (importMode) => {
			const picked = path.join(release, '01 one [scene].wav');
			const sibling = path.join(release, '02 two [scene].wav');
			await fs.writeFile(picked, wavBytes());
			await fs.writeFile(sibling, wavBytes());

			const result = await musicImportService.importFolder('al-imp', release, {
				onlyFilePath: picked,
				importMode
			});

			expect(result.importedFiles.map((file) => file.relativePath)).toEqual(['01 - One.wav']);
			expect(await fs.readdir(path.join(root, 'Test Artist', 'Import Me (2020)'))).toEqual([
				'01 - One.wav'
			]);
			expect((await fs.readdir(release)).sort()).toEqual(
				importMode === 'move'
					? ['02 two [scene].wav']
					: ['01 one [scene].wav', '02 two [scene].wav']
			);
		}
	);

	it('keeps a disc folder while dropping the release folder above it', async () => {
		const disc = path.join(release, 'Import Me', 'Disc 2');
		await fs.mkdir(disc, { recursive: true });
		await fs.writeFile(path.join(disc, '01 - One.wav'), wavBytes());

		await musicImportService.importFolder('al-imp', release);

		const files = testDb.db
			.select()
			.from(schema.trackFiles)
			.where(eq(schema.trackFiles.albumId, 'al-imp'))
			.all();
		expect(files.map((file) => file.relativePath)).toEqual([path.join('Disc 2', '01 - One.wav')]);
		expect(
			await fs
				.stat(path.join(root, 'Test Artist', 'Import Me (2020)', 'Disc 2', '01 - One.wav'))
				.then((stats) => stats.isFile())
		).toBe(true);
	});

	it('copies a flat release unchanged', async () => {
		await fs.writeFile(path.join(release, '01 - One.wav'), wavBytes());

		await musicImportService.importFolder('al-imp', release);

		const files = testDb.db
			.select()
			.from(schema.trackFiles)
			.where(eq(schema.trackFiles.albumId, 'al-imp'))
			.all();
		expect(files.map((file) => file.relativePath)).toEqual(['01 - One.wav']);
	});

	describe('for an upgrade', () => {
		let albumFolder: string;

		beforeEach(async () => {
			// The album lives in a folder Cinephage did not name.
			albumFolder = path.join(root, 'test artist', 'import-me');
			await fs.mkdir(albumFolder, { recursive: true });
			await fs.writeFile(path.join(albumFolder, '01 - One.wav'), wavBytes());
			await fs.writeFile(path.join(albumFolder, '02 - Two.wav'), wavBytes(24));
			await musicImportService.adoptFolder('al-imp', albumFolder);
			testDb.db
				.insert(schema.scoringProfiles)
				.values({
					id: 'music-hires',
					name: 'Hi-res',
					mediaKind: 'music',
					musicTiers: [
						{ kind: 'lossless', label: '24-bit', minBitDepth: 24 },
						{ kind: 'lossless', label: 'Lossless' }
					],
					musicUpgradeUntil: 0
				})
				.run();
			testDb.db.update(schema.albums).set({ qualityProfileId: 'music-hires' }).run();
			testDb.db
				.insert(schema.downloadClients)
				.values({
					id: 'dc-imp',
					name: 'Client',
					implementation: 'qbittorrent',
					host: 'localhost',
					port: 8080
				})
				.run();
			testDb.db
				.insert(schema.downloadQueue)
				.values({
					id: 'dq-imp',
					downloadClientId: 'dc-imp',
					downloadId: 'imp',
					mediaItemId: 'mi-imp',
					title: 'Import Me 24-bit',
					protocol: 'torrent',
					status: 'completed',
					isUpgrade: true
				})
				.run();
		});

		const rows = () =>
			testDb.db.select().from(schema.trackFiles).orderBy(schema.trackFiles.relativePath).all();

		it('replaces only the tracks it improves, in the folder the album already has', async () => {
			await fs.writeFile(path.join(release, '01 - One.wav'), wavBytes(24));
			await fs.writeFile(path.join(release, '02 - Two.wav'), wavBytes(24));
			const untouched = rows()[1].id;

			const result = await musicImportService.importFolder('al-imp', release, {
				queueId: 'dq-imp'
			});

			expect(result).toMatchObject({ albumPath: albumFolder, filesImported: 1 });
			expect(rows().map((row) => [row.relativePath, row.bitDepth, row.trackId])).toEqual([
				['01 - One.wav', 24, 'ti-1'],
				['02 - Two.wav', 24, 'ti-2']
			]);
			expect(rows()[1].id).toBe(untouched);
			expect((await fs.readdir(albumFolder)).sort()).toEqual(['01 - One.wav', '02 - Two.wav']);
			expect(await fs.readFile(path.join(albumFolder, '01 - One.wav'))).toEqual(wavBytes(24));
			// The download goes on seeding.
			expect((await fs.readdir(release)).sort()).toEqual(['01 - One.wav', '02 - Two.wav']);
			expect(testDb.db.select().from(schema.albums).get()?.hasFile).toBe(true);
			expect(
				testDb.db
					.select()
					.from(schema.tracks)
					.all()
					.every((track) => track.hasFile)
			).toBe(true);
		});

		it('names the replacement by the library template, not by the release', async () => {
			await fs.writeFile(path.join(release, '1-01 One.wav'), wavBytes(24));

			await musicImportService.importFolder('al-imp', release, { queueId: 'dq-imp' });

			expect((await fs.readdir(albumFolder)).sort()).toEqual(['01 - One.wav', '02 - Two.wav']);
			expect(rows().map((row) => [row.relativePath, row.bitDepth])).toEqual([
				['01 - One.wav', 24],
				['02 - Two.wav', 24]
			]);
		});

		it('refuses a release that improves nothing and leaves the album alone', async () => {
			await fs.writeFile(path.join(release, '01 - One.wav'), wavBytes());

			await expect(
				musicImportService.importFolder('al-imp', release, { queueId: 'dq-imp' })
			).rejects.toThrow(/not better/);

			expect((await fs.readdir(albumFolder)).sort()).toEqual(['01 - One.wav', '02 - Two.wav']);
			expect(rows()).toHaveLength(2);
		});
	});

	describe('from the download queue', () => {
		beforeEach(() => {
			testDb.db
				.insert(schema.downloadClients)
				.values({
					id: 'dc-queue',
					name: 'Client',
					implementation: 'sabnzbd',
					host: 'localhost',
					port: 8080
				})
				.run();
			testDb.db
				.insert(schema.downloadQueue)
				.values({
					id: 'dq-queue',
					downloadClientId: 'dc-queue',
					downloadId: 'queue',
					mediaItemId: 'mi-imp',
					title: 'Import.Me-GRP',
					protocol: 'usenet',
					status: 'completed',
					outputPath: release
				})
				.run();
		});

		it('runs once when the album page asks while the monitor is importing', async () => {
			await fs.writeFile(path.join(release, '01 - One.wav'), wavBytes());

			const running = musicImportService.importFromQueue('dq-queue');

			await expect(musicImportService.importFromQueueForAlbum('al-imp')).rejects.toThrow(
				/already being imported/
			);
			await expect(running).resolves.toMatchObject({ status: 'imported', filesImported: 1 });
			expect(testDb.db.select().from(schema.downloadQueue).get()?.status).toBe('imported');
		});

		it('takes a second request again once the first one is over', async () => {
			await fs.writeFile(path.join(release, '01 - One.wav'), wavBytes());

			await musicImportService.importFromQueueForAlbum('al-imp', { dryRun: true });

			await expect(musicImportService.importFromQueueForAlbum('al-imp')).resolves.toMatchObject({
				status: 'imported',
				filesImported: 1
			});
		});
	});
});

describe('MusicImportService.adoptFolder', () => {
	let folder: string;

	beforeEach(async () => {
		clearTestDb(testDb);
		testDb.db
			.insert(schema.mediaItems)
			.values({ id: 'mi-adopt', kind: 'album', title: 'Adopt Me', year: 2020 })
			.run();
		testDb.db.insert(schema.artists).values({ id: 'ar-adopt', name: 'Test Artist' }).run();
		testDb.db
			.insert(schema.albums)
			.values({
				id: 'al-adopt',
				mediaItemId: 'mi-adopt',
				artistId: 'ar-adopt',
				title: 'Adopt Me',
				year: 2020,
				hasFile: false
			})
			.run();
		testDb.db
			.insert(schema.tracks)
			.values([
				{
					id: 'tr-1',
					albumId: 'al-adopt',
					title: 'One',
					discNumber: 1,
					trackNumber: 1,
					position: 1
				},
				{
					id: 'tr-2',
					albumId: 'al-adopt',
					title: 'Two',
					discNumber: 1,
					trackNumber: 2,
					position: 2
				}
			])
			.run();

		folder = await fs.mkdtemp(path.join(os.tmpdir(), 'cine-adopt-'));
		await fs.writeFile(path.join(folder, '01 - One.wav'), wavBytes());
		await fs.writeFile(path.join(folder, '02 - Two.wav'), wavBytes());
	});

	afterEach(async () => {
		await fs.rm(folder, { recursive: true, force: true });
	});

	afterAll(() => {
		destroyTestDb(testDb);
	});

	it('records the files where they are and links them to the tracklist', async () => {
		const result = await musicImportService.adoptFolder('al-adopt', folder);

		expect(result.status).toBe('imported');
		expect(result.filesImported).toBe(2);
		expect(result.tracksMatched).toBe(2);
		expect(result.albumPath).toBe(folder);

		const files = testDb.db
			.select()
			.from(schema.trackFiles)
			.where(eq(schema.trackFiles.albumId, 'al-adopt'))
			.all();
		expect(files).toHaveLength(2);
		expect(files.map((file) => file.trackId).sort()).toEqual(['tr-1', 'tr-2']);
		expect(files.every((file) => file.format === 'WAVE' || file.format === 'WAV')).toBe(true);

		const album = testDb.db
			.select()
			.from(schema.albums)
			.where(eq(schema.albums.id, 'al-adopt'))
			.get();
		expect(album?.path).toBe(folder);
		expect(album?.hasFile).toBe(true);

		const tracks = testDb.db
			.select()
			.from(schema.tracks)
			.where(eq(schema.tracks.albumId, 'al-adopt'))
			.all();
		expect(tracks.every((track) => track.hasFile)).toBe(true);

		const item = testDb.db
			.select()
			.from(schema.mediaItems)
			.where(eq(schema.mediaItems.id, 'mi-adopt'))
			.get();
		expect(item?.path).toBe(folder);
	});

	it('does not mark a track owned when no file matched it', async () => {
		testDb.db
			.insert(schema.tracks)
			.values({
				id: 'tr-3',
				albumId: 'al-adopt',
				title: 'Three',
				discNumber: 1,
				trackNumber: 3,
				position: 3
			})
			.run();

		await musicImportService.adoptFolder('al-adopt', folder);

		const tracks = testDb.db
			.select()
			.from(schema.tracks)
			.where(eq(schema.tracks.albumId, 'al-adopt'))
			.all();
		expect(tracks.find((track) => track.id === 'tr-1')?.hasFile).toBe(true);
		expect(tracks.find((track) => track.id === 'tr-2')?.hasFile).toBe(true);
		expect(tracks.find((track) => track.id === 'tr-3')?.hasFile).toBe(false);
	});

	it('is idempotent: adopting the same folder twice keeps one row per file', async () => {
		await musicImportService.adoptFolder('al-adopt', folder);
		await musicImportService.adoptFolder('al-adopt', folder);

		const files = testDb.db
			.select()
			.from(schema.trackFiles)
			.where(eq(schema.trackFiles.albumId, 'al-adopt'))
			.all();
		expect(files).toHaveLength(2);
	});

	it('refuses a folder with no audio instead of marking the album owned', async () => {
		const empty = await fs.mkdtemp(path.join(os.tmpdir(), 'cine-adopt-empty-'));
		try {
			await expect(musicImportService.adoptFolder('al-adopt', empty)).rejects.toThrow(
				/No audio files found/
			);
			const album = testDb.db
				.select()
				.from(schema.albums)
				.where(eq(schema.albums.id, 'al-adopt'))
				.get();
			expect(album?.hasFile).toBe(false);
		} finally {
			await fs.rm(empty, { recursive: true, force: true });
		}
	});
});
