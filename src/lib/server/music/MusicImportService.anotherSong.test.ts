/**
 * An upgrade puts a better file in place of the one a track has. A single, or
 * another edition of the album, can give a track's number to another song, and
 * that must not cost the library the file it holds.
 *
 * The search, the grab, the importer and the files are real, on a test
 * database and temporary folders. The indexers and the client are stand-ins.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as schema from '#lib/server/db/schema.js';
import { callHandler } from '../../../test/api-helper.js';
import { clearTestDb, createTestDb, destroyTestDb } from '../../../test/db-helper.js';

const testDb = createTestDb();

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	},
	get sqlite() {
		return testDb.sqlite;
	},
	initializeDatabase: vi.fn().mockResolvedValue(undefined)
}));

// The guard caches the root folders, and every test here has new ones.
vi.mock('#lib/server/filesystem/path-guard.js', async (importOriginal) => ({
	...(await importOriginal<object>()),
	isPathInsideManagedRoot: async () => true
}));

const RELEASE = 'The Paper Lanterns - Glass Harbour 24BIT FLAC';

vi.mock('#lib/server/indexers/IndexerManager.js', () => ({
	getIndexerManager: async () => ({
		search: async () => ({
			releases: [
				{
					title: RELEASE,
					guid: 'release-1',
					protocol: 'usenet',
					categories: [3040],
					downloadUrl: 'http://indexer.test/1',
					size: 40_000_000
				}
			],
			indexerResults: [],
			searchTimeMs: 0
		})
	})
}));
const addDownload = vi.hoisted(() => vi.fn(async () => 'download-1'));
vi.mock('#lib/server/downloadClients/DownloadClientManager.js', () => {
	const client = { id: 'client-1', name: 'Client', categoryMap: { music: 'music' } };
	const instance = { addDownload, getDownloads: async () => [] };
	return {
		getDownloadClientManager: () => ({
			getClientForProtocol: async () => ({ client, instance }),
			getClientInstance: async () => instance,
			getClient: async () => client
		})
	};
});

const { musicGrabService } = await import('./MusicGrabService.js');
const { musicImportService } = await import('./MusicImportService.js');
const { searchMusicUpgrades } = await import('./MusicUpgradeSearch.js');
const { POST: retryRoute } = await import('../../../routes/api/queue/[id]/retry/+server.js');

const OTHER_SONGS =
	'The better files of this release are other songs than the files they would replace';
const UNREADABLE = 'The better files of this release could not be read';
const NOT_BETTER = 'The release is not better than the files the album already has';

interface Song {
	/** What is heard; the file is told apart by it. */
	song: string;
	track?: number;
	bits?: 16 | 24;
	/** The title tag, when it is not the song's name; null for none. */
	title?: string | null;
	name?: string;
	/** What the file holds, when it is not the WAV audio of the song. */
	bytes?: Buffer;
}

const written: Array<{ content: string; bytes: Buffer }> = [];

/** One second of WAV audio with a title and a track number in its INFO list. */
function audio({ song, track, bits = 16, title = song }: Song): Buffer {
	const chunk = (id: string, data: Buffer) => {
		const header = Buffer.alloc(8);
		header.write(id);
		header.writeUInt32LE(data.length, 4);
		return Buffer.concat([header, data, Buffer.alloc(data.length % 2)]);
	};
	const text = (id: string, value: string) => chunk(id, Buffer.from(`${value}\0`, 'latin1'));
	const rate = 44_100;
	const format = Buffer.alloc(16);
	format.writeUInt16LE(1, 0);
	format.writeUInt16LE(1, 2);
	format.writeUInt32LE(rate, 4);
	format.writeUInt32LE((rate * bits) / 8, 8);
	format.writeUInt16LE(bits / 8, 12);
	format.writeUInt16LE(bits, 14);
	const body = Buffer.concat([
		Buffer.from('WAVE'),
		chunk('fmt ', format),
		chunk('data', Buffer.alloc((rate * bits) / 8, song)),
		chunk(
			'LIST',
			Buffer.concat([
				Buffer.from('INFO'),
				...(title === null ? [] : [text('INAM', title)]),
				...(track === undefined ? [] : [text('ITRK', String(track))])
			])
		)
	]);
	const file = chunk('RIFF', body);
	written.push({ content: `${song}, ${bits} bit`, bytes: file });
	return file;
}

/** Five seconds of silence as MP3 frames, without any tag. */
function mp3(): Buffer {
	const frame = Buffer.alloc(417);
	frame.writeUInt32BE(0xfffb9000);
	return Buffer.concat(Array(200).fill(frame));
}

const TRACKS = ['Opening Bell', 'Paper Boats', 'Glass Harbour'];

let base: string;
let albumFolder: string;
let job: string;

beforeEach(async () => {
	written.length = 0;
	addDownload.mockClear();
	clearTestDb(testDb);
	testDb.db.delete(schema.blocklist).run();
	base = await mkdtemp(join(tmpdir(), 'cinephage-another-song-'));
	albumFolder = join(base, 'library', 'The Paper Lanterns', 'Glass Harbour');
	job = join(base, 'complete', 'music', RELEASE);
	testDb.db
		.insert(schema.scoringProfiles)
		.values({
			id: 'hires',
			name: 'Hi-res',
			mediaKind: 'music',
			musicTiers: [
				{ kind: 'lossless', label: '24-bit', minBitDepth: 24 },
				{ kind: 'lossless', label: 'Lossless' }
			],
			musicUpgradeUntil: 0
		})
		.run();
	testDb.db
		.insert(schema.downloadClients)
		.values({
			id: 'client-1',
			name: 'Client',
			implementation: 'sabnzbd',
			host: 'localhost',
			port: 8080,
			downloadPathLocal: join(base, 'complete')
		})
		.run();
	testDb.db
		.insert(schema.rootFolders)
		.values({ id: 'root-1', name: 'Music', path: join(base, 'library'), mediaType: 'music' })
		.run();
	testDb.db
		.insert(schema.mediaItems)
		.values({ id: 'item-1', kind: 'album', title: 'Glass Harbour' })
		.run();
	testDb.db.insert(schema.artists).values({ id: 'artist-1', name: 'The Paper Lanterns' }).run();
	testDb.db
		.insert(schema.albums)
		.values({
			id: 'album-1',
			mediaItemId: 'item-1',
			artistId: 'artist-1',
			title: 'Glass Harbour',
			rootFolderId: 'root-1',
			qualityProfileId: 'hires'
		})
		.run();
	for (const [index, title] of TRACKS.entries()) {
		testDb.db
			.insert(schema.tracks)
			.values({
				id: `track-${index + 1}`,
				albumId: 'album-1',
				title,
				discNumber: 1,
				trackNumber: index + 1,
				position: index + 1
			})
			.run();
	}
});

afterEach(() => rm(base, { recursive: true, force: true }));
afterAll(() => destroyTestDb(testDb));

async function write(folder: string, songs: Song[]) {
	await mkdir(folder, { recursive: true });
	for (const song of songs) {
		const name = song.name ?? `0${song.track} - ${song.song}.wav`;
		if (song.bytes) written.push({ content: `${song.song}, ${name}`, bytes: song.bytes });
		await writeFile(join(folder, name), song.bytes ?? audio(song));
	}
}

/** An album whose files a scan found, linked to the tracks by their numbers. */
async function libraryHolds(songs: Song[]) {
	await write(albumFolder, songs);
	await musicImportService.adoptFolder('album-1', albumFolder);
}

/** An album of stream shortcuts, one of them left, as after the others were deleted by hand. */
async function holdsShortcut() {
	await mkdir(albumFolder, { recursive: true });
	await writeFile(join(albumFolder, '01 Opening Bell.strm'), 'http://localhost/stream');
	testDb.db
		.insert(schema.trackFiles)
		.values({
			albumId: 'album-1',
			trackId: 'track-1',
			relativePath: '01 Opening Bell.strm',
			sizeBytes: 23
		})
		.run();
	testDb.db.update(schema.albums).set({ path: albumFolder, hasFile: true }).run();
}

const FULL_ALBUM: Song[] = TRACKS.map((song, index) => ({ song, track: index + 1 }));

/** What the files of the album hold, compared byte for byte. */
async function heard() {
	const files: Record<string, string | undefined> = {};
	for (const name of (await readdir(albumFolder)).sort()) {
		const content = await readFile(join(albumFolder, name));
		files[name] = written.find(({ bytes }) => bytes.equals(content))?.content;
	}
	return files;
}

const fileRows = () =>
	testDb.db.select().from(schema.trackFiles).orderBy(schema.trackFiles.relativePath).all();
const queueRow = () => testDb.db.select().from(schema.downloadQueue).get()!;

/** The grabbed release is downloaded with these files, and imported. */
async function finishDownload(songs: Song[]) {
	await write(job, songs);
	testDb.db.update(schema.downloadQueue).set({ status: 'completed', outputPath: job }).run();
	expect(queueRow().isUpgrade).toBe(true);
	return musicImportService.importFromQueue(queueRow().id);
}

async function upgradeWith(songs: Song[]) {
	await musicGrabService.grabAlbum('album-1', { releaseGuid: 'release-1' });
	return finishDownload(songs);
}

/** How the import ends, so that a test can look at the files first. */
const outcome = (done: Promise<{ status: string }>) =>
	done.then(
		({ status }) => status,
		(error: Error) => error.message
	);

const SINGLE: Song = { song: 'Glass Harbour', track: 1, bits: 24 };

describe('an upgrade whose file is another song than the one in the library', () => {
	it('leaves the library alone when a single has the number of another track', async () => {
		await libraryHolds(FULL_ALBUM);
		const [files, rows] = [await heard(), fileRows()];

		const result = await outcome(upgradeWith([SINGLE]));

		expect(await heard()).toEqual(files);
		expect(result).toBe(OTHER_SONGS);
		expect(files['01 - Opening Bell.wav']).toBe('Opening Bell, 16 bit');
		expect(fileRows()).toEqual(rows);
		expect(queueRow()).toMatchObject({ status: 'failed', errorMessage: OTHER_SONGS });
	});

	it('does so when nobody asked for the upgrade, and does not grab the release again', async () => {
		await libraryHolds(FULL_ALBUM);
		const files = await heard();

		expect(await searchMusicUpgrades()).toMatchObject({ grabbed: 1 });
		const result = await outcome(finishDownload([SINGLE]));

		expect(await heard()).toEqual(files);
		expect(result).toBe(OTHER_SONGS);
		expect(testDb.db.select().from(schema.blocklist).all()).toMatchObject([
			{ title: RELEASE, albumId: 'album-1', reason: 'import_failed' }
		]);
		expect(await searchMusicUpgrades()).toMatchObject({ searched: 1, grabbed: 0 });
	});

	it('keeps the file of the track that a B-side has the number of', async () => {
		await libraryHolds(FULL_ALBUM);
		const files = await heard();

		const result = await outcome(
			upgradeWith([SINGLE, { song: 'Harbour Demo', track: 2, bits: 24 }])
		);

		expect(await heard()).toEqual(files);
		expect(result).toBe(OTHER_SONGS);
	});

	it('goes by what the library file says it is, not by the track it is linked to', async () => {
		// An edition with two songs in the other order, so the numbers linked
		// them to each other's track. One of them is in the better quality.
		await libraryHolds([
			{ song: 'Opening Bell', track: 1 },
			{ song: 'Glass Harbour', track: 2 },
			{ song: 'Paper Boats', track: 3, bits: 24 }
		]);

		await upgradeWith(FULL_ALBUM.map((song) => ({ ...song, bits: 24 })));

		expect(await heard()).toEqual({
			'01 - Opening Bell.wav': 'Opening Bell, 24 bit',
			'02 - Glass Harbour.wav': 'Glass Harbour, 16 bit',
			'03 - Paper Boats.wav': 'Paper Boats, 24 bit'
		});
	});

	it('still takes the files of the release that are the same song', async () => {
		await libraryHolds(FULL_ALBUM);

		const result = await upgradeWith([SINGLE, { song: 'Paper Boats', track: 2, bits: 24 }]);

		expect(result).toMatchObject({ status: 'imported', filesImported: 1 });
		expect(queueRow().status).toBe('imported');
		expect(await heard()).toEqual({
			'01 - Opening Bell.wav': 'Opening Bell, 16 bit',
			'02 - Paper Boats.wav': 'Paper Boats, 24 bit',
			'03 - Glass Harbour.wav': 'Glass Harbour, 16 bit'
		});
		// Not everything of the download is in the library, so it stays.
		expect(await readdir(job)).toHaveLength(2);
	});

	it.each([null, '', 'Track 01'])(
		'takes the title of the track for a file tagged %j',
		async (title) => {
			await libraryHolds([{ song: 'Opening Bell', track: 1, title }]);

			const result = await outcome(upgradeWith([SINGLE]));

			expect(await heard()).toEqual({ '01 - Opening Bell.wav': 'Opening Bell, 16 bit' });
			expect(result).toBe(OTHER_SONGS);
		}
	);

	it('goes by the title tag of a download that is named after the release', async () => {
		await libraryHolds(FULL_ALBUM);
		const files = await heard();

		const result = await outcome(upgradeWith([{ ...SINGLE, name: `${RELEASE}.wav` }]));

		expect(await heard()).toEqual(files);
		expect(result).toBe(OTHER_SONGS);
	});

	it('keeps a song that the title of the other one begins with', async () => {
		await libraryHolds([{ song: 'Opening Bell', track: 1 }]);

		const result = await outcome(
			upgradeWith([{ song: 'Opening Bell Reprise', track: 1, bits: 24 }])
		);

		expect(await heard()).toEqual({ '01 - Opening Bell.wav': 'Opening Bell, 16 bit' });
		expect(result).toBe(OTHER_SONGS);
	});

	it('keeps a part of a song when the release has the other part', async () => {
		await libraryHolds([{ song: 'Opening Bell (Part 1)', track: 1 }]);
		const files = await heard();

		const result = await outcome(
			upgradeWith([{ song: 'Opening Bell, Pt. 2 (2015 Remaster)', track: 1, bits: 24 }])
		);

		expect(await heard()).toEqual(files);
		expect(result).toBe(OTHER_SONGS);
	});

	it('leaves a track alone when one of its files is another song', async () => {
		await libraryHolds([
			{ song: 'Opening Bell', track: 1 },
			{ song: 'Harbour Demo', name: 'Harbour Demo.wav' }
		]);
		testDb.db.update(schema.trackFiles).set({ trackId: 'track-1' }).run();
		const files = await heard();

		const result = await outcome(upgradeWith([{ song: 'Opening Bell', track: 1, bits: 24 }]));

		expect(await heard()).toEqual(files);
		expect(result).toBe(OTHER_SONGS);
	});
});

describe('an upgrade, as before', () => {
	it.each([
		{ library: 'Opening Bell', download: 'Opening Bell' },
		{ library: 'Opening Bell', download: 'OPENING BÉLL!' },
		{ library: 'Opening Bell', download: 'Opening Bell (Remastered 2015)' },
		{ library: 'Opening Bell (Album Version)', download: 'Opening Bell' },
		{ library: 'Opening Bell (Part 1)', download: 'Opening Bell, Part 1 (2015 Remaster)' },
		{ library: 'Opening Bell, Pt. 1', download: 'Opening Bell, Part 1' }
	])('replaces "$library" with a better "$download"', async ({ library, download }) => {
		await libraryHolds([{ song: 'Opening Bell', track: 1, title: library }]);

		await upgradeWith([{ song: 'Opening Bell', track: 1, bits: 24, title: download }]);

		expect(await heard()).toEqual({ '01 - Opening Bell.wav': 'Opening Bell, 24 bit' });
	});

	it('replaces a file whose title tag is a placeholder', async () => {
		await libraryHolds([{ song: 'Opening Bell', track: 1, title: 'Track 01' }]);

		await upgradeWith([{ song: 'Opening Bell', track: 1, bits: 24 }]);

		expect(await heard()).toEqual({ '01 - Opening Bell.wav': 'Opening Bell, 24 bit' });
	});

	it('replaces a file when the title tag of the download is a placeholder', async () => {
		await libraryHolds([{ song: 'Opening Bell', track: 1 }]);

		await upgradeWith([{ song: 'Opening Bell', track: 1, bits: 24, title: 'Track 01' }]);

		expect(await heard()).toEqual({ '01 - Opening Bell.wav': 'Opening Bell, 24 bit' });
	});

	// A name holds the artist, the disc or a placeholder as often as the title.
	it.each([
		{ name: '01 - Opening Bell.wav', library: null },
		{ name: '1-01 Opening Bell.wav', library: 'Opening Bell (Album Version)' },
		{ name: '01-the_paper_lanterns-dont_look_back.wav', library: "Don't Look Back" },
		{ name: '01 Track 1.wav', library: 'Opening Bell' },
		{ name: '01.wav', library: 'Opening Bell', track: 1 },
		{ name: `${RELEASE}.wav`, library: 'Opening Bell', track: 1 }
	])(
		'does not compare the name of a download without a title tag: $name',
		async ({ name, library, track }) => {
			await libraryHolds([{ song: 'Opening Bell', track: 1, title: library }]);

			await upgradeWith([{ song: 'Opening Bell', track, bits: 24, title: null, name }]);

			expect(await heard()).toEqual({ '01 - Opening Bell.wav': 'Opening Bell, 24 bit' });
		}
	);

	it('puts the real file in place of a stream shortcut, whatever its title', async () => {
		await holdsShortcut();

		await upgradeWith([{ song: 'Opening Bell', track: 1, bits: 24, title: 'Opening Bell, Pt. 1' }]);

		expect(await heard()).toEqual({ '01 - Opening Bell.wav': 'Opening Bell, 24 bit' });
	});

	it('adds the file of a track that has none', async () => {
		await libraryHolds([{ song: 'Opening Bell', track: 1 }]);

		await upgradeWith([{ song: 'Paper Boats', track: 2, bits: 24 }]);

		expect(await heard()).toEqual({
			'01 - Opening Bell.wav': 'Opening Bell, 16 bit',
			'02 - Paper Boats.wav': 'Paper Boats, 24 bit'
		});
	});

	it.each([{ song: 'Opening Bell' }, { song: 'Glass Harbour' }])(
		'is refused as not better when $song has the same quality',
		async ({ song }) => {
			await libraryHolds(FULL_ALBUM);
			const files = await heard();

			const result = await outcome(upgradeWith([{ song, track: 1 }]));

			expect(await heard()).toEqual(files);
			expect(result).toBe(NOT_BETTER);
		}
	);
});

describe('an upgrade whose file cannot be read', () => {
	/** As large as a short song, and no audio in it. */
	const damaged = (fill = 1) => Buffer.alloc(100 * 1024, fill);
	const inLibrary: Song = { song: 'Opening Bell', name: '01 - Opening Bell.mp3', bytes: mp3() };

	// The tag reader fails on the first and finds nothing in the second.
	it.each(['01 - Opening Bell.flac', '01 - Opening Bell.wav'])(
		'keeps the library file, whatever the name of the other promises: %s',
		async (name) => {
			await libraryHolds([inLibrary]);
			const [files, rows] = [await heard(), fileRows()];

			const result = await outcome(upgradeWith([{ song: 'Opening Bell', name, bytes: damaged() }]));

			expect(await heard()).toEqual(files);
			expect(files['01 - Opening Bell.mp3']).toBeDefined();
			expect(result).toBe(UNREADABLE);
			expect(fileRows()).toEqual(rows);
			expect(queueRow()).toMatchObject({ status: 'failed', errorMessage: UNREADABLE });
			expect(testDb.db.select().from(schema.blocklist).all()).toMatchObject([
				{ title: RELEASE, albumId: 'album-1', reason: 'import_failed' }
			]);
		}
	);

	it('still takes the files of the release that can be read', async () => {
		await libraryHolds([inLibrary, { song: 'Paper Boats', track: 2 }]);

		const result = await upgradeWith([
			{ song: 'Opening Bell', name: '01 - Opening Bell.flac', bytes: damaged() },
			{ song: 'Paper Boats', track: 2, bits: 24 }
		]);

		expect(result).toMatchObject({ status: 'imported', filesImported: 1 });
		expect(await heard()).toEqual({
			'01 - Opening Bell.mp3': 'Opening Bell, 01 - Opening Bell.mp3',
			'02 - Paper Boats.wav': 'Paper Boats, 24 bit'
		});
	});

	it('says so when the other files of the release are other songs', async () => {
		await libraryHolds([inLibrary, { song: 'Paper Boats', track: 2 }]);
		const files = await heard();

		const result = await outcome(
			upgradeWith([
				{ song: 'Opening Bell', name: '01 - Opening Bell.flac', bytes: damaged() },
				{ song: 'Harbour Demo', track: 2, bits: 24 }
			])
		);

		expect(await heard()).toEqual(files);
		expect(result).toBe(`${OTHER_SONGS} or could not be read`);
	});

	it('is taken as before for a track without a file', async () => {
		await libraryHolds([{ song: 'Paper Boats', track: 2 }]);

		await upgradeWith([{ song: 'Opening Bell', name: '01 - Opening Bell.flac', bytes: damaged() }]);

		expect(await heard()).toEqual({
			'01 - Opening Bell.flac': 'Opening Bell, 01 - Opening Bell.flac',
			'02 - Paper Boats.wav': 'Paper Boats, 16 bit'
		});
	});

	it('is taken as before in place of a stream shortcut', async () => {
		await holdsShortcut();

		await upgradeWith([{ song: 'Opening Bell', name: '01 - Opening Bell.flac', bytes: damaged() }]);

		expect(Object.keys(await heard())).toEqual(['01 - Opening Bell.flac']);
	});

	// The header says all there is to ask without decoding the audio.
	it('is not noticed when only the audio behind an intact header is damaged', async () => {
		await libraryHolds([inLibrary]);
		const header = Buffer.from('fLaC\x80\0\0\x22\x10\0\x10\0\0\0\0\0\0\0', 'latin1');
		// 44.1 kHz, 16 bit, 180 seconds
		const stream = Buffer.alloc(24);
		stream.writeBigUInt64BE((44100n << 44n) | (1n << 41n) | (15n << 36n) | 7_938_000n);

		await upgradeWith([
			{
				song: 'Opening Bell',
				name: '01 - Opening Bell.flac',
				bytes: Buffer.concat([header, stream, damaged()])
			}
		]);

		expect(Object.keys(await heard())).toEqual(['01 - Opening Bell.flac']);
	});

	it('is replaced by a readable file of the same track, as before', async () => {
		await libraryHolds([
			{ song: 'Opening Bell', name: '01 - Opening Bell.flac', bytes: damaged() }
		]);

		await upgradeWith([{ song: 'Opening Bell', track: 1, bits: 24 }]);

		expect(await heard()).toEqual({ '01 - Opening Bell.wav': 'Opening Bell, 24 bit' });
	});
});

describe('what an upgrade reports', () => {
	it.each([
		{ held: 'another song', other: { ...SINGLE } },
		{ held: 'a file that is not better', other: { song: 'Opening Bell', track: 1 } }
	])('names only the files it placed, beside $held', async ({ other }) => {
		await libraryHolds(FULL_ALBUM);

		const result = await upgradeWith([other, { song: 'Paper Boats', track: 2, bits: 24 }]);

		expect(result).toMatchObject({
			filesImported: 1,
			importedFiles: [{ relativePath: '02 - Paper Boats.wav', trackId: 'track-2' }]
		});
		expect(result.importedFiles).toHaveLength(1);
	});
});

describe('Retry on a refused upgrade', () => {
	const retry = () =>
		callHandler<Record<string, unknown>>(retryRoute, 'POST', undefined, {
			params: { id: queueRow().id },
			auth: 'admin'
		});
	/** The indexer's size is not that of the files; the client's is. */
	const refused = async (songs: Song[], downloadUrl: string | null = 'http://indexer.test/1') => {
		const reason = await outcome(upgradeWith(songs));
		testDb.db
			.update(schema.downloadQueue)
			.set({ downloadUrl, size: 100 * 1024 })
			.run();
		return reason;
	};
	const unreadable: Song = {
		song: 'Opening Bell',
		name: '01 - Opening Bell.flac',
		bytes: Buffer.alloc(100 * 1024, 1)
	};

	it.each([
		{ refusal: OTHER_SONGS, download: SINGLE, url: 'http://indexer.test/1' },
		{ refusal: OTHER_SONGS, download: SINGLE, url: null },
		{ refusal: UNREADABLE, download: unreadable, url: 'http://indexer.test/1' }
	])(
		'looks at the files again and does not download them again: $refusal, $url',
		async ({ refusal, download, url }) => {
			await libraryHolds([{ song: 'Opening Bell', name: '01 - Opening Bell.mp3', bytes: mp3() }]);
			const files = await heard();
			expect(await refused([download], url)).toBe(refusal);

			const { status, data } = await retry();

			expect(data).toEqual({ success: false, error: refusal });
			expect(status).toBe(400);
			expect(addDownload).toHaveBeenCalledOnce();
			expect(queueRow()).toMatchObject({
				status: 'failed',
				errorMessage: refusal,
				outputPath: job
			});
			expect(await heard()).toEqual(files);
		}
	);

	it('imports them once the wrong title in the library is corrected', async () => {
		await libraryHolds([{ song: 'Opening Bell', track: 1, title: 'Harbour Demo' }]);
		expect(await refused([{ song: 'Opening Bell', track: 1, bits: 24 }])).toBe(OTHER_SONGS);
		await write(albumFolder, [{ song: 'Opening Bell', track: 1 }]);

		const { status, data } = await retry();

		expect(data).toMatchObject({ success: true, retryMode: 'import', importStatus: 'imported' });
		expect(status).toBe(200);
		expect(addDownload).toHaveBeenCalledOnce();
		expect(await heard()).toEqual({ '01 - Opening Bell.wav': 'Opening Bell, 24 bit' });
	});
});
