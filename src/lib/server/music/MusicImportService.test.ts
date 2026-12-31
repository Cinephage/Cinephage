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
import { asMappedPath } from '../../../test/path-helper';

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

import {
	invalidateFileManagementCache,
	setFileManagementSettings
} from '#lib/server/settings/file-management.js';
import { fileManagementSchema } from '#lib/validation/schemas.js';
import {
	getDownloadClientManager,
	resetDownloadClientManager
} from '#lib/server/downloadClients/DownloadClientManager.js';
import { getDownloadMonitor } from '#lib/server/downloadClients/monitoring/DownloadMonitorService.js';
import type { DownloadInfo } from '#lib/server/downloadClients/core/interfaces.js';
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

/** Links and names that differ only in case need a POSIX filesystem. */
const onPosix = it.skipIf(process.platform === 'win32');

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

	describe('of a finished usenet download', () => {
		let downloads: string;
		let job: string;
		let albumFolder: string;

		beforeEach(async () => {
			// As deep as a real job folder: a short path is never deleted.
			downloads = path.join(release, 'downloads', 'complete', 'music');
			job = path.join(downloads, 'Import.Me-GRP');
			await fs.mkdir(job, { recursive: true });
			albumFolder = path.join(root, 'Test Artist', 'Import Me (2020)');
			invalidateFileManagementCache();
			testDb.db.delete(schema.settings).run();
			testDb.db
				.insert(schema.downloadClients)
				.values({
					id: 'dc-nzb',
					name: 'Client',
					implementation: 'sabnzbd',
					host: 'localhost',
					port: 8080,
					categoryMap: { music: 'music' },
					downloadPathLocal: path.join(release, 'downloads', 'complete'),
					tempPathLocal: path.join(release, 'downloads', 'incomplete')
				})
				.run();
			testDb.db
				.insert(schema.downloadQueue)
				.values({
					id: 'dq-nzb',
					downloadClientId: 'dc-nzb',
					downloadId: 'nzb',
					mediaItemId: 'mi-imp',
					title: 'Import.Me-GRP',
					protocol: 'usenet',
					status: 'completed',
					outputPath: job
				})
				.run();
		});

		afterEach(() => {
			vi.restoreAllMocks();
			invalidateFileManagementCache();
			testDb.db.delete(schema.settings).run();
		});

		const exists = (target: string) =>
			fs.lstat(target).then(
				() => true,
				() => false
			);
		const write = async (relativePath: string, content: Buffer | string = wavBytes()) => {
			const target = path.join(job, relativePath);
			await fs.mkdir(path.dirname(target), { recursive: true });
			await fs.writeFile(target, content);
		};
		const queueWith = (values: Partial<typeof schema.downloadQueue.$inferInsert>) =>
			testDb.db.update(schema.downloadQueue).set(values).run();
		const queueStatus = () => testDb.db.select().from(schema.downloadQueue).get()?.status;
		/** Imports from the queue and says whether the job folder is still there. */
		const keepsSource = async (): Promise<boolean> => {
			const result = await musicImportService.importFromQueue('dq-nzb');
			expect(result.status).toBe('imported');
			expect(queueStatus()).toBe('imported');
			return exists(job);
		};

		it('deletes the job folder, not only the album folder in it, and nothing above', async () => {
			await write('Import Me/01 - One.wav');
			await write('Import Me/02 - Two.wav');
			await write('Import Me/front.JPG', 'image');
			await write('import.me-grp.nfo', 'info');
			await write('import.me-grp.vol00+01.par2', 'parity');
			await fs.mkdir(path.join(downloads, 'Other.Download-GRP'));

			expect(await keepsSource()).toBe(false);

			expect(await fs.readdir(downloads)).toEqual(['Other.Download-GRP']);
			expect((await fs.readdir(albumFolder)).sort()).toEqual(['01 - One.wav', '02 - Two.wav']);
			expect(await fs.readFile(path.join(albumFolder, '01 - One.wav'))).toEqual(wavBytes());
		});

		it('deletes it when the album page asked for the import', async () => {
			await write('01 - One.wav');

			await musicImportService.importFromQueueForAlbum('al-imp');

			expect(await exists(job)).toBe(false);
		});

		describe('names of the job folder', () => {
			const deletes = async (title: string, name: string): Promise<boolean> => {
				const folder = path.join(downloads, name);
				await fs.mkdir(folder, { recursive: true });
				await fs.writeFile(path.join(folder, '01 - One.wav'), wavBytes());
				queueWith({ title, outputPath: folder });
				await musicImportService.importFromQueue('dq-nzb');
				expect(queueStatus()).toBe('imported');
				return !(await exists(folder));
			};

			onPosix.each([
				['the title', 'Import.Me-GRP', 'Import.Me-GRP'],
				['a second folder of that name', 'Import.Me-GRP', 'Import.Me-GRP.1'],
				['spaces instead of dots', 'Import.Me-GRP', 'Import Me-GRP'],
				['underscores instead of spaces', 'Import Me [2020]', 'Import_Me_[2020]'],
				['characters a filesystem rejects', 'AC/DC: "Import" Me?', 'AC_DC_ _Import_ Me_'],
				['a trailing dot removed', 'Import Me vol.', 'Import Me vol'],
				['accents in another form', 'Import M\u00e9-GRP', 'Import Me\u0301-GRP']
			])('deletes a folder with %s', async (_what, title, name) => {
				expect(await deletes(title, name)).toBe(true);
			});

			onPosix.each([
				['another name', 'Import.Me-GRP', 'Other.Download-GRP'],
				['more than the title', 'Import.Me-GRP', 'Import.Me-GRP.and.more'],
				['less than the title', 'Import.Me-GRP', 'Import.Me'],
				['a name in other case', 'Import.Me-GRP', 'import.me-grp'],
				['a number that is not a counter', 'Import.Me', 'Import.Me.2020'],
				['the mark of a job that is still unpacked', 'Import.Me-GRP', '_UNPACK_Import.Me-GRP'],
				['the number of a job in progress', 'Import.Me-GRP', 'Import.Me-GRP.#12'],
				['a title without letters', '...', '_']
			])('keeps a folder with %s', async (_what, title, name) => {
				expect(await deletes(title, name)).toBe(false);
			});
		});

		describe('when the client reports the only folder in the job folder', () => {
			beforeEach(async () => {
				await write('Import Me/01 - One.wav');
				queueWith({ outputPath: path.join(job, 'Import Me') });
			});

			it('deletes both', async () => {
				expect(await keepsSource()).toBe(false);
				expect(await fs.readdir(downloads)).toEqual([]);
			});

			it('leaves the job folder when something else is in it', async () => {
				await write('Import Me.cue', 'cue');

				expect(await keepsSource()).toBe(true);
				expect(await fs.readdir(job)).toEqual(['Import Me.cue']);
			});

			it('leaves the job folder when it is a base folder of the client', async () => {
				testDb.db.update(schema.downloadClients).set({ downloadPathLocal: job }).run();

				expect(await keepsSource()).toBe(true);
				expect(await fs.readdir(job)).toEqual([]);
			});

			it('looks no further up than that', async () => {
				await write('a/b/01 - One.wav');
				queueWith({ outputPath: path.join(job, 'a', 'b') });

				expect(await keepsSource()).toBe(true);
				expect(await fs.readdir(path.join(job, 'a', 'b'))).toEqual(['01 - One.wav']);
			});
		});

		describe('with files already in the library', () => {
			beforeEach(async () => {
				await write('01 - One.wav');
				await write('02 - Two.wav');
				await fs.mkdir(albumFolder, { recursive: true });
			});

			it('deletes the source when they are the same', async () => {
				await fs.writeFile(path.join(albumFolder, '01 - One.wav'), wavBytes());

				expect(await keepsSource()).toBe(false);
				expect(await exists(path.join(albumFolder, '02 - Two.wav'))).toBe(true);
			});

			it('keeps the source when one was cut off by an earlier attempt', async () => {
				await fs.writeFile(path.join(albumFolder, '01 - One.wav'), wavBytes().subarray(0, 70_000));

				expect(await keepsSource()).toBe(true);
				expect(await exists(path.join(job, '01 - One.wav'))).toBe(true);
			});

			it('keeps the source when one has the same size and other content', async () => {
				const edited = wavBytes();
				edited[edited.length - 1] = 1;
				await fs.writeFile(path.join(albumFolder, '01 - One.wav'), edited);

				expect(await keepsSource()).toBe(true);
				expect(await fs.readFile(path.join(albumFolder, '01 - One.wav'))).toEqual(edited);
			});

			onPosix('keeps the source when one is a link into it', async () => {
				await fs.symlink(path.join(job, '01 - One.wav'), path.join(albumFolder, '01 - One.wav'));

				expect(await keepsSource()).toBe(true);
				expect(await fs.readFile(path.join(albumFolder, '01 - One.wav'))).toEqual(wavBytes());
			});

			onPosix('keeps the source when one is a link to another file in it', async () => {
				// Same content, so only the place it points to tells.
				await fs.symlink(path.join(job, '02 - Two.wav'), path.join(albumFolder, '01 - One.wav'));

				expect(await keepsSource()).toBe(true);
				expect(await fs.readFile(path.join(albumFolder, '01 - One.wav'))).toEqual(wavBytes());
			});

			it('keeps the source when one is the same file under a second path', async () => {
				// What a second mount of the download folder looks like: another path,
				// the same device and inode.
				await fs.link(path.join(job, '01 - One.wav'), path.join(albumFolder, '01 - One.wav'));

				expect(await keepsSource()).toBe(true);
				expect((await fs.readdir(job)).sort()).toEqual(['01 - One.wav', '02 - Two.wav']);
			});
		});

		it('keeps the source when a file grew after it was copied', async () => {
			await write('01 - One.wav');
			const copyFile = fs.copyFile;
			vi.spyOn(fs, 'copyFile').mockImplementation(async (from, to, mode) => {
				await copyFile(from, to, mode);
				await fs.appendFile(from as string, 'more');
			});

			expect(await keepsSource()).toBe(true);
			expect(await fs.readdir(job)).toEqual(['01 - One.wav']);
		});

		describe('writes the library files to disk first', () => {
			const spyOnSync = (
				sync: (target: string, original: () => Promise<void>) => Promise<void>
			) => {
				const open = fs.open;
				vi.spyOn(fs, 'open').mockImplementation(async (target, flags, mode) => {
					const handle = await open(target, flags, mode);
					const original = handle.sync.bind(handle);
					handle.sync = () => sync(target as string, original);
					return handle;
				});
			};

			it('all of them before anything is deleted', async () => {
				await write('01 - One.wav');
				await write('02 - Two.wav');
				const order: string[] = [];
				spyOnSync(async (target, original) => {
					await original();
					order.push(`sync ${path.relative(albumFolder, target)}`);
				});
				const unlink = fs.unlink;
				vi.spyOn(fs, 'unlink').mockImplementation(async (target) => {
					order.push(`unlink ${path.relative(job, target as string)}`);
					await unlink(target);
				});

				expect(await keepsSource()).toBe(false);
				expect(order.slice(0, 2).sort()).toEqual(['sync 01 - One.wav', 'sync 02 - Two.wav']);
				expect(order.slice(2).sort()).toEqual(['unlink 01 - One.wav', 'unlink 02 - Two.wav']);
			});

			it('and keeps the source when that fails', async () => {
				await write('01 - One.wav');
				spyOnSync(() => Promise.reject(new Error('EIO: i/o error, fsync')));

				expect(await keepsSource()).toBe(true);
				expect(await fs.readdir(job)).toEqual(['01 - One.wav']);
			});
		});

		it.each([
			['the job folder', 'front.jpg'],
			['the album folder in it', 'Import Me/front.jpg'],
			['a disc folder', 'Import Me/CD1/front.jpg']
		])('deletes a cover image in %s', async (_what, relativePath) => {
			await write('Import Me/CD1/01 - One.wav');
			await write('Import Me/CD2/01 - Two.wav');
			await write(relativePath, 'image');

			expect(await keepsSource()).toBe(false);
		});

		it.each(['Scans/01.jpg', 'Import Me/Artwork/back.png', 'Import Me/CD1/Booklet/01.jpeg'])(
			'keeps the source when images have a folder of their own (%s)',
			async (relativePath) => {
				await write('Import Me/CD1/01 - One.wav');
				await write('Import Me/CD2/01 - Two.wav');
				await write(relativePath, 'image');

				expect(await keepsSource()).toBe(true);
				expect(await exists(path.join(job, relativePath))).toBe(true);
			}
		);

		onPosix('keeps the source when two of its files share one name in the library', async () => {
			await write('01 - One.wav');
			await write('01 - One.WAV', wavBytes(24));

			expect(await keepsSource()).toBe(true);
			expect((await fs.readdir(job)).sort()).toEqual(['01 - One.WAV', '01 - One.wav']);
		});

		it.each([
			['a track too small to be imported', '02 - Two.wav'],
			['audio in a folder the importer skips', 'Samples/02 - Two.wav'],
			['audio below the depth the importer reads', 'a/b/c/d/e/02 - Two.wav'],
			['a cue sheet', 'Import Me.cue'],
			['an archive', 'cd2.rar'],
			['an audio format the importer does not know', '02 - Two.dsf'],
			['a file without an extension', '3f2a9c']
		])('keeps the source when it holds %s', async (_what, relativePath) => {
			await write('01 - One.wav');
			await write(relativePath, relativePath === '02 - Two.wav' ? 'short' : wavBytes());

			expect(await keepsSource()).toBe(true);
			expect(await exists(path.join(job, '01 - One.wav'))).toBe(true);
			expect(await exists(path.join(job, relativePath))).toBe(true);
		});

		onPosix('keeps the source when it holds a link', async () => {
			const elsewhere = path.join(release, '02 - Two.wav');
			await fs.writeFile(elsewhere, wavBytes());
			await write('01 - One.wav');
			await fs.symlink(elsewhere, path.join(job, '02 - Two.wav'));

			expect(await keepsSource()).toBe(true);
			expect((await fs.readdir(job)).sort()).toEqual(['01 - One.wav', '02 - Two.wav']);
		});

		it('keeps the source when another file took the place of one while it was copied', async () => {
			await write('01 - One.wav');
			const other = wavBytes();
			other[other.length - 1] = 1;
			// What the exclusive copy answers when the name was taken after the look at it.
			vi.spyOn(fs, 'copyFile').mockImplementation(async (_from, to) => {
				await fs.writeFile(to as string, other);
				throw Object.assign(new Error('EEXIST: file already exists'), { code: 'EEXIST' });
			});

			expect(await keepsSource()).toBe(true);
			expect(await fs.readFile(path.join(albumFolder, '01 - One.wav'))).toEqual(other);
		});

		describe('with a file the library gives another name', () => {
			beforeEach(() => write('1-01 One.wav'));

			it('deletes the source', async () => {
				expect(await keepsSource()).toBe(false);
				expect(await fs.readFile(path.join(albumFolder, '01 - One.wav'))).toEqual(wavBytes());
			});

			it('keeps the source when the library has other content under that name', async () => {
				const edited = wavBytes();
				edited[edited.length - 1] = 1;
				await fs.mkdir(albumFolder, { recursive: true });
				await fs.writeFile(path.join(albumFolder, '01 - One.wav'), edited);

				expect(await keepsSource()).toBe(true);
				expect(await fs.readdir(albumFolder)).toEqual(['01 - One.wav']);
				expect(await fs.readFile(path.join(albumFolder, '01 - One.wav'))).toEqual(edited);
			});
		});

		describe('into a root folder that keeps links as links', () => {
			beforeEach(() => {
				testDb.db.update(schema.rootFolders).set({ preserveSymlinks: true }).run();
			});

			it('deletes the source of regular files', async () => {
				await write('01 - One.wav');

				expect(await keepsSource()).toBe(false);
				expect((await fs.lstat(path.join(albumFolder, '01 - One.wav'))).isFile()).toBe(true);
			});

			onPosix('keeps the source when it holds a link', async () => {
				const elsewhere = path.join(release, '02 - Two.wav');
				await fs.writeFile(elsewhere, wavBytes());
				await write('01 - One.wav');
				await fs.symlink(elsewhere, path.join(job, '02 - Two.wav'));

				expect(await keepsSource()).toBe(true);
				expect((await fs.readdir(job)).sort()).toEqual(['01 - One.wav', '02 - Two.wav']);
			});
		});

		it('deletes the source of a job the monitor has just seen finish', async () => {
			// The state and the folder the clean-up asks for are what the monitor
			// writes to the row before it hands it to the importer.
			queueWith({ status: 'downloading', outputPath: null });
			await write('01 - One.wav');
			const row = testDb.db.select().from(schema.downloadQueue).get();
			const client = testDb.db.select().from(schema.downloadClients).get();
			const finished = {
				id: 'nzb',
				hash: 'nzb',
				name: 'Import.Me-GRP',
				status: 'completed',
				progress: 1,
				size: wavBytes().length,
				downloadSpeed: 0,
				uploadSpeed: 0,
				savePath: job,
				contentPath: job
			} as DownloadInfo;
			// @ts-expect-error - the private update the poll loop runs before the hand-over
			await getDownloadMonitor().updateQueueItem(row, finished, client);

			expect(testDb.db.select().from(schema.downloadQueue).get()).toMatchObject({
				status: 'completed',
				outputPath: asMappedPath(job)
			});
			expect(await keepsSource()).toBe(false);
		});

		// The monitor also hands over a job that is paused at 100 %, and the reports
		// page one in "postprocessing". Any state but "completed" keeps the folder.
		it.each(['paused', 'postprocessing', 'downloading'])(
			'keeps the source when the download was "%s", not completed',
			async (status) => {
				queueWith({ status });
				await write('01 - One.wav');

				expect(await keepsSource()).toBe(true);
				expect(await fs.readdir(job)).toEqual(['01 - One.wav']);
			}
		);

		// A debrid download is moved out of its folder by the import itself.
		it.each(['torrent', 'soulseek', 'streaming'])(
			'keeps the source of a %s download',
			async (protocol) => {
				queueWith({ protocol });
				await write('01 - One.wav');

				expect(await keepsSource()).toBe(true);
				expect(await fs.readdir(job)).toEqual(['01 - One.wav']);
			}
		);

		it.each(['copy', 'symlink'] as const)(
			'keeps the source in import mode "%s"',
			async (importMode) => {
				await setFileManagementSettings(fileManagementSchema.parse({ importMode }));
				await write('01 - One.wav');

				expect(await keepsSource()).toBe(true);
			}
		);

		it('keeps the source on a dry run', async () => {
			await write('01 - One.wav');

			await musicImportService.importFromQueueForAlbum('al-imp', { dryRun: true });

			expect(await fs.readdir(job)).toEqual(['01 - One.wav']);
			expect(await exists(albumFolder)).toBe(false);
		});

		it('keeps a folder that is imported without a queue row', async () => {
			await write('01 - One.wav');

			await musicImportService.importFolder('al-imp', job);

			expect(await fs.readdir(job)).toEqual(['01 - One.wav']);
		});

		it('keeps a folder that is adopted where it is', async () => {
			await write('01 - One.wav');

			await musicImportService.adoptFolder('al-imp', job);

			expect(await fs.readdir(job)).toEqual(['01 - One.wav']);
		});

		it('keeps a folder other than the one the queue row names', async () => {
			await write('Import Me/01 - One.wav');

			await musicImportService.importFolder('al-imp', path.join(job, 'Import Me'), {
				queueId: 'dq-nzb'
			});

			expect(await fs.readdir(path.join(job, 'Import Me'))).toEqual(['01 - One.wav']);
		});

		it('keeps the source when only the path of the client is known', async () => {
			queueWith({ outputPath: null, clientDownloadPath: job });
			await write('01 - One.wav');

			expect(await keepsSource()).toBe(true);
		});

		it('keeps the source when the import fails half-way', async () => {
			await write('Disc 1/01 - One.wav');
			await write('Disc 2/01 - Two.wav');
			await fs.mkdir(albumFolder, { recursive: true });
			await fs.writeFile(path.join(albumFolder, 'Disc 2'), 'in the way');

			await expect(musicImportService.importFromQueue('dq-nzb')).rejects.toThrow();

			expect(queueStatus()).toBe('failed');
			expect((await fs.readdir(job)).sort()).toEqual(['Disc 1', 'Disc 2']);
			expect(await exists(path.join(job, 'Disc 1', '01 - One.wav'))).toBe(true);
		});

		describe('that overlaps a library root folder', () => {
			it.each([
				['is one', () => job],
				['lies inside one', () => path.join(release, 'downloads')],
				['contains one', () => path.join(job, 'library')]
			])('keeps the source when it %s', async (_what, rootPath) => {
				await write('01 - One.wav');
				testDb.db
					.insert(schema.rootFolders)
					.values({ id: 'rf-other', name: 'Other', path: rootPath(), mediaType: 'movie' })
					.run();

				expect(await keepsSource()).toBe(true);
				expect(await fs.readdir(job)).toEqual(['01 - One.wav']);
			});

			onPosix('sees through a link', async () => {
				await write('01 - One.wav');
				const link = path.join(release, 'library');
				await fs.symlink(downloads, link);
				testDb.db
					.insert(schema.rootFolders)
					.values({ id: 'rf-other', name: 'Other', path: link, mediaType: 'movie' })
					.run();

				expect(await keepsSource()).toBe(true);
			});
		});

		onPosix('keeps a folder close to the top of the filesystem', async () => {
			const shallow = await fs.mkdtemp('/tmp/cine-short-');
			try {
				await fs.writeFile(path.join(shallow, '01 - One.wav'), wavBytes());
				queueWith({ title: path.basename(shallow), outputPath: shallow });

				await musicImportService.importFromQueue('dq-nzb');

				expect(queueStatus()).toBe('imported');
				expect(await fs.readdir(shallow)).toEqual(['01 - One.wav']);
			} finally {
				await fs.rm(shallow, { recursive: true, force: true });
			}
		});

		onPosix('keeps such a folder also behind a long path with a link in it', async () => {
			const shallow = await fs.mkdtemp('/tmp/cine-short-');
			try {
				const real = path.join(shallow, 'Import.Me-GRP');
				await fs.mkdir(real);
				await fs.writeFile(path.join(real, '01 - One.wav'), wavBytes());
				await fs.symlink(shallow, path.join(downloads, 'link'));
				queueWith({ outputPath: path.join(downloads, 'link', 'Import.Me-GRP') });

				expect(await keepsSource()).toBe(true);
				expect(await fs.readdir(real)).toEqual(['01 - One.wav']);
			} finally {
				await fs.rm(shallow, { recursive: true, force: true });
			}
		});

		onPosix('keeps a job path that is a link', async () => {
			const real = path.join(downloads, 'elsewhere');
			await fs.mkdir(real);
			await fs.writeFile(path.join(real, '01 - One.wav'), wavBytes());
			await fs.rmdir(job);
			await fs.symlink(real, job);

			expect(await keepsSource()).toBe(true);
			expect(await fs.readdir(real)).toEqual(['01 - One.wav']);
		});

		describe('in a folder that more than one download uses', () => {
			// The importer refuses the roots and category folders of the download's own
			// client, and what lies above them, as a source. So these folders belong to a
			// second client: the clean-up looks at all clients.
			const otherClient = (values: Partial<typeof schema.downloadClients.$inferInsert>) =>
				testDb.db
					.insert(schema.downloadClients)
					.values({
						id: 'dc-other',
						name: 'Other client',
						implementation: 'sabnzbd',
						host: 'localhost',
						port: 8081,
						...values
					})
					.run();

			it('keeps the base folder of another client', async () => {
				otherClient({ downloadPathLocal: job });
				await write('01 - One.wav');

				expect(await keepsSource()).toBe(true);
			});

			it('keeps a folder with the temp folder of another client in it', async () => {
				otherClient({ tempPathLocal: path.join(job, 'incomplete') });
				await write('01 - One.wav');

				expect(await keepsSource()).toBe(true);
			});

			it('keeps the folder of the music category of another client, also for a job of that name', async () => {
				testDb.db
					.update(schema.downloadClients)
					.set({ categoryMap: { music: 'audio' } })
					.run();
				otherClient({ categoryMap: { music: 'music' } });
				queueWith({ title: 'music', outputPath: downloads });
				await write('01 - One.wav');

				expect(await keepsSource()).toBe(true);
				expect(await fs.readdir(downloads)).toEqual(['Import.Me-GRP']);
			});

			it('keeps a category folder with a name of its own, with all that is in it', async () => {
				// A client set up without job folders reports the folder of the category.
				const shared = path.join(release, 'downloads', 'complete', 'Musik');
				await fs.mkdir(path.join(shared, 'Other.Download-GRP'), { recursive: true });
				await fs.writeFile(path.join(shared, '01 - One.wav'), wavBytes());
				await fs.writeFile(path.join(shared, 'Other.Download-GRP', '01 - Else.wav'), wavBytes());
				await fs.writeFile(path.join(shared, 'Other.Download-GRP', 'front.jpg'), 'image');
				queueWith({ outputPath: shared });
				// A download has no path until the client has finished it.
				otherRow('downloading', null);

				await musicImportService.importFromQueue('dq-nzb');

				expect(queueStatus()).toBe('imported');
				expect((await fs.readdir(shared)).sort()).toEqual(['01 - One.wav', 'Other.Download-GRP']);
				expect((await fs.readdir(path.join(shared, 'Other.Download-GRP'))).sort()).toEqual([
					'01 - Else.wav',
					'front.jpg'
				]);
			});

			const otherRow = (status: string, outputPath: string | null) =>
				testDb.db
					.insert(schema.downloadQueue)
					.values({
						id: 'dq-other',
						downloadClientId: 'dc-nzb',
						downloadId: 'other',
						title: 'Other.Download-GRP',
						protocol: 'usenet',
						status,
						outputPath
					})
					.run();

			it.each(['downloading', 'completed', 'failed', 'seeding-imported'])(
				'keeps it while another download in it is %s',
				async (status) => {
					otherRow(status, path.join(job, 'Other.Download-GRP'));
					await write('01 - One.wav');

					expect(await keepsSource()).toBe(true);
				}
			);

			it.each([
				['is over', 'imported', () => job],
				['lies beside it', 'completed', () => path.join(downloads, 'Import.Me-GRP.1')]
			])('deletes it when the other download %s', async (_what, status, outputPath) => {
				otherRow(status, outputPath());
				await write('01 - One.wav');

				expect(await keepsSource()).toBe(false);
			});
		});

		describe('when SABnzbd has no local path', () => {
			/** Answers the real client like SABnzbd does for one finished job. */
			const stubSabnzbd = (completeDir: string) => {
				const slot = {
					nzo_id: 'nzb',
					name: 'Import.Me-GRP',
					category: 'music',
					status: 'Completed',
					storage: job,
					path: job,
					bytes: 1024,
					completed: 1_700_000_000
				};
				const answers: Record<string, unknown> = {
					get_config: { config: { misc: { complete_dir: completeDir }, categories: [] } },
					history: { history: { slots: [slot], noofslots: 1 } },
					queue: { queue: { slots: [], noofslots: 0 } }
				};
				vi.stubGlobal(
					'fetch',
					vi.fn(async (url: string) => {
						const mode = new URL(url).searchParams.get('mode') ?? '';
						return { ok: true, text: async () => JSON.stringify(answers[mode] ?? {}) };
					})
				);
			};
			/** What the monitor asks before it takes a job off the client. */
			const canBeRemoved = async () => {
				const instance = await getDownloadClientManager().getClientInstance('dc-nzb');
				return (await instance?.getDownload('nzb'))?.canBeRemoved;
			};

			beforeEach(async () => {
				resetDownloadClientManager();
				testDb.db.update(schema.downloadClients).set({ downloadPathLocal: null }).run();
				await write('01 - One.wav');
			});

			afterEach(() => {
				vi.unstubAllGlobals();
				resetDownloadClientManager();
			});

			it('deletes the source when its completed folder is absolute', async () => {
				stubSabnzbd(path.join(release, 'downloads', 'complete'));

				expect(await keepsSource()).toBe(false);
				expect(await canBeRemoved()).toBe(true);
			});

			it('keeps the source when its completed folder is relative', async () => {
				stubSabnzbd('downloads/complete');

				expect(await keepsSource()).toBe(true);
				expect(await canBeRemoved()).toBe(true);
				// The reason: without the folder the job would stay for ever.
				await fs.rm(job, { recursive: true });
				expect(await canBeRemoved()).toBe(false);
			});

			it('keeps the source when it does not answer', async () => {
				vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('ECONNREFUSED')));

				expect(await keepsSource()).toBe(true);
			});
		});

		it('stays imported when the source cannot be deleted', async () => {
			await write('01 - One.wav');
			vi.spyOn(fs, 'unlink').mockRejectedValue(new Error('EACCES: permission denied'));

			expect(await keepsSource()).toBe(true);
			expect(await exists(path.join(albumFolder, '01 - One.wav'))).toBe(true);
		});

		it('never deletes a file that turned up after the check', async () => {
			await write('01 - One.wav');
			const unlink = fs.unlink;
			vi.spyOn(fs, 'unlink').mockImplementation(async (target) => {
				await fs.writeFile(path.join(job, 'late.flac'), 'late');
				await unlink(target);
			});

			expect(await keepsSource()).toBe(true);
			expect(await fs.readdir(job)).toEqual(['late.flac']);
		});

		it('leaves everything alone when the download is already imported', async () => {
			queueWith({ status: 'imported' });
			await write('01 - One.wav');

			expect(await keepsSource()).toBe(true);
			expect(await exists(albumFolder)).toBe(false);
		});

		describe('that upgrades the album', () => {
			beforeEach(async () => {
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
				queueWith({ isUpgrade: true });
			});

			it('deletes the source when every file of it was used', async () => {
				await write('1-01 One.wav', wavBytes(24));

				expect(await keepsSource()).toBe(false);
				// The better file is in the library, under the name the library gives it.
				expect((await fs.readdir(albumFolder)).sort()).toEqual(['01 - One.wav', '02 - Two.wav']);
				expect(await fs.readFile(path.join(albumFolder, '01 - One.wav'))).toEqual(wavBytes(24));
			});

			it('keeps the source when a file was not better', async () => {
				await write('01 - One.wav', wavBytes(24));
				await write('02 - Two.wav', wavBytes(24));

				expect(await keepsSource()).toBe(true);
				expect((await fs.readdir(job)).sort()).toEqual(['01 - One.wav', '02 - Two.wav']);
			});

			it('keeps the source when a file belongs to no track', async () => {
				await write('01 - One.wav', wavBytes(24));
				await write('09 - Hidden.wav', wavBytes(24));

				expect(await keepsSource()).toBe(true);
			});

			it('keeps the source when nothing was better', async () => {
				await write('01 - One.wav');

				await expect(musicImportService.importFromQueue('dq-nzb')).rejects.toThrow(/not better/);

				expect(queueStatus()).toBe('failed');
				expect(await fs.readdir(job)).toEqual(['01 - One.wav']);
			});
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

		it('runs once when the monitor asks while the album page is importing', async () => {
			await fs.writeFile(path.join(release, '01 - One.wav'), wavBytes());

			const running = musicImportService.importFromQueueForAlbum('al-imp');

			await expect(musicImportService.importFromQueue('dq-queue')).rejects.toThrow(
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
