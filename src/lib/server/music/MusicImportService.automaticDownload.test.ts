/**
 * An album that has its files is downloaded again without anybody picking the
 * release. The songs it has must not get a second file each, and nothing that
 * may be something else may be left out for that.
 *
 * That is a setting, off by default: the tests have it switched on, those at the
 * end are about the setting itself and about the imports while it is off.
 *
 * The importer, the monitor, the grab, the routes and the files are real, on a
 * test database and temporary folders. The indexers and the client are
 * stand-ins.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	access,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rename,
	rm,
	symlink,
	writeFile
} from 'node:fs/promises';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { eq } from 'drizzle-orm';
import { parseFile } from 'music-metadata';
import * as schema from '#lib/server/db/schema.js';
import type { TaggedAudioFile } from './audio-folder.js';
import type { DownloadInfo, IDownloadClient } from '#lib/server/downloadClients/core/interfaces.js';
import type { DownloadClient } from '#lib/types/downloadClient.js';
import type { MusicReleaseCandidate } from './MusicSearchService.js';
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

// The real tag reader; one test changes what it says of one file.
vi.mock('music-metadata', async (importOriginal) => {
	const real = await importOriginal<typeof import('music-metadata')>();
	return { ...real, parseFile: vi.fn(real.parseFile) };
});

const publishImport = vi.hoisted(() => vi.fn());
vi.mock('#lib/server/notifications/core/app-events.js', async (importOriginal) => ({
	...(await importOriginal<object>()),
	publishImport
}));

const RELEASE = 'The Paper Lanterns - Glass Harbour FLAC';
const HASH = 'a'.repeat(40);
let offered: Record<string, unknown>;

vi.mock('#lib/server/indexers/IndexerManager.js', () => ({
	getIndexerManager: async () => ({
		search: async () => ({ releases: [offered], indexerResults: [], searchTimeMs: 0 })
	})
}));

/** What the client reports; every test sets it. */
let inClient: DownloadInfo[] = [];
const instance = {
	// Like the torrent clients: a torrent they still have is refused, with what they have of it.
	addDownload: async ({ infoHash }: { infoHash?: string }) => {
		const existingTorrent = inClient.find(({ hash }) => hash.toLowerCase() === infoHash);
		if (!existingTorrent) return infoHash ?? 'job-2';
		throw Object.assign(new Error('Torrent already exists'), {
			isDuplicate: true,
			existingTorrent
		});
	},
	getDownloads: async () => inClient,
	getDownload: async () => inClient[0] ?? null
} as unknown as IDownloadClient;
const clientRow = () => testDb.db.select().from(schema.downloadClients).get()!;
/** The torrent a debrid provider has; null for none. */
let atProvider: string | null = null;
const debrid = {
	provider: 'realdebrid',
	findByInfoHash: async () => atProvider,
	submit: async () => ({ providerItemId: 'provider-2' })
};

vi.mock('#lib/server/downloadClients/DownloadClientManager.js', () => ({
	getDownloadClientManager: () => ({
		getClientForProtocol: async () => ({ client: clientRow(), instance }),
		getClientInstance: async () => instance,
		getClient: async () => clientRow(),
		getDebridClientForAcquisition: async () => ({ client: clientRow(), adapter: debrid })
	})
}));

const { downloadMonitor } = await import('#lib/server/downloadClients/monitoring/index.js');
const { invalidateFileManagementCache, setFileManagementSettings } =
	await import('#lib/server/settings/file-management.js');
const { fileManagementSchema } = await import('#lib/validation/schemas.js');
const { musicImportService } = await import('./MusicImportService.js');
const { musicGrabService } = await import('./MusicGrabService.js');
const { musicProfileService } = await import('./MusicProfileService.js');
const { libraryHasSong, setSkipsSongsAlreadyInLibrary, skipsSongsAlreadyInLibrary } =
	await import('./song-in-library.js');
const { readAudioTags } = await import('./audio-folder.js');
const { DebridError } = await import('#lib/server/downloadClients/debrid/debrid-adapter.js');
const { soulseekSearchService } = await import('./soulseek/SoulseekSearch.js');
const artistSearch = await import('../../../routes/api/music/artists/[id]/search/+server.js');
const queueRetry = await import('../../../routes/api/queue/[id]/retry/+server.js');
const albumSearch = await import('../../../routes/api/music/albums/[id]/auto-search/+server.js');
const settingsRoute = await import('../../../routes/api/music/settings/+server.js');
const { searchMissingMusic } = await import('./MusicMonitoringSearch.js');
const { startImportJob, getPlaylistJob } = await import('./playlists/jobs.js');
const { setCachedRelease } = await import('./playlists/cache.js');

const TITLES = ['Opening Bell', 'Paper Boats', 'Glass Harbour'];

interface Song {
	/** The title tag; null for none. */
	title: string | null;
	track?: number;
	disc?: number;
	/** Null for no such tag. */
	album?: string | null;
	artist?: string | null;
	isrc?: string[];
	/** The MusicBrainz id of the recording. */
	recording?: string;
	bits?: number;
	seconds?: number;
	channels?: number;
	/** Size of the audio. */
	bytes?: number;
	/** The end of the audio is missing; the header does not say so. */
	cutOff?: boolean;
	/** Size of the cover art. */
	cover?: number;
}

/**
 * A FLAC file. `take` says which release it is from: it is the content of the
 * audio, and it gives every release a size of its own.
 */
function flac(take: number, song: Song): Buffer {
	const {
		title,
		track,
		disc,
		album = 'Glass Harbour',
		artist = 'The Paper Lanterns',
		isrc = [],
		recording,
		bits = 16,
		seconds = 200,
		channels = 2,
		bytes = 70_000 + take * 100,
		cutOff = false,
		cover = 0
	} = song;
	const comments = [
		...(album === null ? [] : [`ALBUM=${album}`]),
		...(artist === null ? [] : [`ARTIST=${artist}`]),
		...isrc.map((code) => `ISRC=${code}`),
		...(recording ? [`MUSICBRAINZ_TRACKID=${recording}`] : []),
		...(title === null ? [] : [`TITLE=${title}`]),
		...(track ? [`TRACKNUMBER=${track}`] : []),
		...(disc ? [`DISCNUMBER=${disc}`] : [])
	].map((comment) => {
		const text = Buffer.from(comment);
		const length = Buffer.alloc(4);
		length.writeUInt32LE(text.length);
		return Buffer.concat([length, text]);
	});
	const count = Buffer.alloc(8);
	count.writeUInt32LE(comments.length, 4);
	const block = (type: number, data: Buffer) => {
		const header = Buffer.alloc(4);
		header.writeUInt32BE(data.length);
		header[0] = type;
		return Buffer.concat([header, data]);
	};
	const info = Buffer.alloc(34);
	info.writeUInt16BE(4096);
	info.writeBigUInt64BE(
		(44_100n << 44n) |
			(BigInt(channels - 1) << 41n) |
			(BigInt(bits - 1) << 36n) |
			BigInt(44_100 * seconds),
		10
	);
	const audio = Buffer.alloc(bytes, take);
	const lastFrame = Math.max(0, Math.ceil((44_100 * seconds) / 4096) - 1);
	const writeFrame = (number: number, at: number) =>
		Buffer.concat([
			Buffer.from([0xff, 0xf8, 0xc9, 0x18]),
			Buffer.from(String.fromCodePoint(number))
		]).copy(audio, at);
	// A file that was cut off still has the frames before the cut.
	if (lastFrame > 0) writeFrame(lastFrame - 1, bytes - 2000);
	if (!cutOff) writeFrame(lastFrame, bytes - 1000);
	return Buffer.concat([
		Buffer.from('fLaC'),
		block(0, info),
		...(cover ? [block(6, Buffer.alloc(cover))] : []),
		block(0x84, Buffer.concat([count, ...comments])),
		audio
	]);
}

/** ID3 tags for the first song of the album. */
function id3(cover = 0): Buffer {
	const tag = (id: string, data: string | Buffer) => {
		const header = Buffer.alloc(11);
		header.write(id, 0, 'latin1');
		header.writeUInt32BE(data.length + 1, 4);
		return Buffer.concat([header, Buffer.from(data)]);
	};
	const tags = Buffer.concat([
		tag('TIT2', TITLES[0]),
		tag('TPE1', 'The Paper Lanterns'),
		tag('TALB', 'Glass Harbour'),
		tag('TRCK', '1'),
		// What the header with the length of an MP3 file is called, too.
		tag('TENC', 'Info'),
		tag('APIC', Buffer.concat([Buffer.from('image/png\0\x03\0'), Buffer.alloc(cover)]))
	]);
	const size = [21, 14, 7, 0].map((bits) => (tags.length >> bits) & 127);
	return Buffer.concat([Buffer.from([0x49, 0x44, 0x33, 3, 0, 0, ...size]), tags]);
}

/** A WAV file of 20 seconds that names its length twice: in the size of its sound and in a chunk of its own. */
function wav(take: number, rate = 8000): Buffer {
	const chunk = (id: string, data: Buffer) => {
		const header = Buffer.alloc(8);
		header.write(id, 'latin1');
		header.writeUInt32LE(data.length, 4);
		return Buffer.concat([header, data, Buffer.alloc(data.length % 2)]);
	};
	const format = Buffer.alloc(16);
	format.writeUInt16LE(1);
	format.writeUInt16LE(1, 2);
	format.writeUInt32LE(rate, 4);
	format.writeUInt32LE(rate, 8);
	format.writeUInt16LE(1, 12);
	format.writeUInt16LE(8, 14);
	const samples = Buffer.alloc(4);
	samples.writeUInt32LE(20 * rate);
	const chunks = [
		chunk('fmt ', format),
		chunk('fact', samples),
		chunk('id3 ', id3()),
		chunk('data', Buffer.alloc(20 * rate, take))
	];
	return chunk('RIFF', Buffer.concat([Buffer.from('WAVE'), ...chunks]));
}

interface Mp3 {
	/** Size of the cover art. */
	cover?: number;
	/** The share of the audio that is there: the header goes on naming the whole length. */
	kept?: number;
	/**
	 * The header that names the length: "Info" is the one of a constant bitrate,
	 * "Xing" of a variable one, which can have a quality, and "VBRI" the one of
	 * another encoder. Null for none.
	 */
	header?: 'Info' | 'Xing' | 'Xing with a quality' | 'VBRI' | null;
	/** The bitrate of the first four frames. */
	start?: 128 | 320;
}

/** An MP3 file of 20 seconds. */
function mp3(take: number, kbps: 128 | 256 | 320, options: Mp3 = {}): Buffer {
	const { cover = 0, kept = 1, header = 'Info', start = kbps } = options;
	const frame = (rate: number) => {
		const bytes = Buffer.alloc(Math.floor((144_000 * rate) / 44_100), take);
		Buffer.from([0xff, 0xfb, { 128: 0x90, 256: 0xd0, 320: 0xe0 }[rate]!, 0]).copy(bytes);
		return bytes.fill(0, 4, 40);
	};
	const count = Math.round((20 * 44_100) / 1152);
	const frames = Array.from({ length: count }, (_, index) => frame(index < 4 ? start : kbps));
	const first = frame(kbps).fill(0, 4);
	const size = first.length + Buffer.concat(frames).length;
	first.write(header?.slice(0, 4) ?? '', 36, 'latin1');
	if (header === 'VBRI') {
		first.writeUInt16BE(1, 40);
		first.writeUInt32BE(size, 46);
		first.writeUInt32BE(count, 50);
	} else {
		first.writeUInt32BE(header === 'Xing with a quality' ? 0b1011 : 0b11, 40);
		first.writeUInt32BE(count, 44);
		first.writeUInt32BE(size, 48);
	}
	return Buffer.concat([
		id3(cover),
		...(header ? [first] : []),
		...frames.slice(0, Math.round(count * kept))
	]);
}

/** An APE file of 20 seconds. */
function ape(take: number, bytes = 80_000 + take * 100): Buffer {
	const sound = Buffer.alloc(bytes, take);
	const header = Buffer.alloc(76);
	header.write('MAC ', 'latin1');
	header.writeUInt16LE(3990, 4);
	header.writeUInt32LE(52, 8);
	header.writeUInt32LE(24, 12);
	header.writeUInt32LE(sound.length, 24);
	header.writeUInt32LE(20 * 44_100, 60);
	header.writeUInt32LE(1, 64);
	header.writeUInt16LE(16, 68);
	header.writeUInt16LE(2, 70);
	header.writeUInt32LE(44_100, 72);
	return Buffer.concat([id3(), header, sound]);
}

/** A WavPack file of 20 seconds. */
function wavPack(take: number): Buffer {
	const sound = Buffer.alloc(80_000 + take * 100, take);
	const header = Buffer.alloc(36);
	header.write('wvpk', 'latin1');
	header.writeUInt32LE(header.length - 8 + sound.length, 4);
	header.writeUInt16LE(0x410, 8);
	header.writeUInt32LE(20 * 44_100, 12);
	header.writeUInt32LE(20 * 44_100, 20);
	// 16 bits, the first and the last block of its samples, 44100 Hz.
	header.writeUInt32LE(1 | (3 << 11) | (9 << 23), 24);
	header.writeUInt8(0x8a, 32);
	header.writeUIntLE(sound.length / 2, 33, 3);
	return Buffer.concat([id3(), header, sound]);
}

/** The album as release `take` has it, or some of its tracks, under scene names. */
function release(take: number, tracks = [1, 2, 3], song: Partial<Song> = {}) {
	return Object.fromEntries(
		tracks.map((track) => [
			`0${track}-grp${take}.flac`,
			flac(take, { title: TITLES[track - 1], track, ...song })
		])
	);
}

let base: string;
let complete: string;
let library: string;
let albumFolder: string;

beforeEach(async () => {
	clearTestDb(testDb);
	for (const table of ['blocklist', 'downloadHistory', 'importFailures', 'settings'] as const) {
		testDb.db.delete(schema[table]).run();
	}
	invalidateFileManagementCache();
	setSkipsSongsAlreadyInLibrary(true);
	publishImport.mockClear();
	vi.stubGlobal('fetch', () => {
		throw new Error('No network in tests');
	});
	offered = {};
	inClient = [];
	atProvider = null;
	base = await mkdtemp(join(tmpdir(), 'cinephage-automatic-download-'));
	complete = join(base, 'downloads', 'complete');
	library = join(base, 'library');
	albumFolder = join(library, 'The Paper Lanterns', 'Glass Harbour (2020)');
	testDb.db
		.insert(schema.downloadClients)
		.values({
			id: 'client-1',
			name: 'Client',
			implementation: 'sabnzbd',
			host: 'localhost',
			port: 8080,
			downloadPathLocal: complete,
			downloadPathRemote: complete,
			categoryMap: { music: 'music' }
		})
		.run();
	testDb.db
		.insert(schema.rootFolders)
		.values({ id: 'root-1', name: 'Music', path: library, mediaType: 'music' })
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
			year: 2020,
			rootFolderId: 'root-1'
		})
		.run();
	TITLES.forEach((title, index) => addTrack(title, index + 1));
});

afterEach(async () => {
	// The next test uses the same ids.
	await vi.waitFor(
		() => expect(['1', '2'].some((id) => musicImportService.isImporting(id))).toBe(false),
		{ timeout: 10_000 }
	);
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
	await rm(base, { recursive: true, force: true });
});

afterAll(() => destroyTestDb(testDb));

function addTrack(title: string, trackNumber: number, discNumber = 1) {
	testDb.db
		.insert(schema.tracks)
		.values({
			id: `track-${discNumber}-${trackNumber}`,
			albumId: 'album-1',
			title,
			discNumber,
			trackNumber,
			position: discNumber * 100 + trackNumber
		})
		.run();
}

function callFirstTrack(title: string) {
	const first = eq(schema.tracks.id, 'track-1-1');
	testDb.db.update(schema.tracks).set({ title }).where(first).run();
}

const jobFolder = (id: string) => join(complete, 'music', `Release.GRP${id}`);

async function writeFiles(folder: string, files: Record<string, Buffer>) {
	for (const [name, content] of Object.entries(files)) {
		await mkdir(dirname(join(folder, name)), { recursive: true });
		await writeFile(join(folder, name), content);
	}
}

/** A finished download of the album that a search grabbed by itself. */
async function addDownload(
	id: '1' | '2',
	files: Record<string, Buffer>,
	values: Partial<typeof schema.downloadQueue.$inferInsert> = {}
): Promise<string> {
	const outputPath = values.outputPath ?? jobFolder(id);
	await writeFiles(outputPath, files);
	testDb.db
		.insert(schema.downloadQueue)
		.values({
			id,
			downloadClientId: 'client-1',
			downloadId: `job-${id}`,
			title: `Release.GRP${id}`,
			protocol: 'torrent',
			status: 'completed',
			mediaItemId: 'item-1',
			outputPath,
			addedAt: `2020-01-0${id}T00:00:00.000Z`,
			isAutomatic: true,
			...values
		})
		.run();
	return id;
}

const importNow = async (...args: Parameters<typeof addDownload>) =>
	musicImportService.importFromQueue(await addDownload(...args));

const queueRow = (id: string) =>
	testDb.db.select().from(schema.downloadQueue).where(eq(schema.downloadQueue.id, id)).get()!;

/** Why the history says something about a download, by the release it is from. */
const historyOf = (title: string) =>
	testDb.db
		.select({ status: schema.downloadHistory.status, reason: schema.downloadHistory.statusReason })
		.from(schema.downloadHistory)
		.where(eq(schema.downloadHistory.title, title))
		.all();

/** The files below a folder, each with the release it is from. */
async function takesIn(folder: string): Promise<Record<string, number>> {
	const entries = await readdir(folder, { recursive: true, withFileTypes: true });
	const takes: Record<string, number> = {};
	for (const entry of entries.filter((it) => !it.isDirectory())) {
		const file = join(entry.parentPath, entry.name);
		takes[relative(folder, file)] = (await readFile(file)).at(-1)!;
	}
	return takes;
}

/** An M4A file with tags and a length, and without an audio track. */
function m4aWithoutAudio(take: number, title: string, seconds = 200): Buffer {
	const atom = (type: string, ...data: Buffer[]) => {
		const header = Buffer.alloc(8);
		header.writeUInt32BE(8 + Buffer.concat(data).length);
		header.write(type, 4, 'latin1');
		return Buffer.concat([header, ...data]);
	};
	const text = (type: string, value: string) =>
		atom(type, atom('data', Buffer.from([0, 0, 0, 1, 0, 0, 0, 0]), Buffer.from(value)));
	const length = Buffer.alloc(100);
	length.writeUInt32BE(1, 12);
	length.writeUInt32BE(seconds, 16);
	const tags = atom('ilst', text('\xa9nam', title), text('\xa9alb', 'Glass Harbour'));
	return Buffer.concat([
		atom('ftyp', Buffer.from('M4A \0\0\0\0')),
		atom('moov', atom('mvhd', length), atom('udta', atom('meta', Buffer.alloc(4), tags))),
		atom('mdat', Buffer.alloc(70_000 + take * 100, take))
	]);
}

/** The recorded files: name, track and whether the row describes the file on disk. */
async function recorded() {
	const rows = testDb.db.select().from(schema.trackFiles).orderBy(schema.trackFiles.relativePath);
	return Promise.all(
		rows.all().map(async ({ relativePath, trackId, sizeBytes }) => {
			const content = await readFile(join(albumFolder, relativePath));
			return [relativePath, trackId, sizeBytes === content.length ? 'right size' : 'wrong size'];
		})
	);
}

const FIRST_ON_DISK = {
	'01 - Opening Bell.flac': 1,
	'02 - Paper Boats.flac': 1,
	'03 - Glass Harbour.flac': 1
};
const FIRST_RECORDED = [
	['01 - Opening Bell.flac', 'track-1-1', 'right size'],
	['02 - Paper Boats.flac', 'track-1-2', 'right size'],
	['03 - Glass Harbour.flac', 'track-1-3', 'right size']
];

async function expectLibraryUntouched() {
	expect(await takesIn(albumFolder)).toEqual(FIRST_ON_DISK);
	expect(await recorded()).toEqual(FIRST_RECORDED);
}

const LEFT_OUT = 'the library already has in the same or a better quality';

describe('an album that has all its files', () => {
	beforeEach(async () => {
		await importNow('1', release(1));
		publishImport.mockClear();
	});

	it('gets no second set of files, and the history says why', async () => {
		const result = await importNow('2', release(2));

		await expectLibraryUntouched();
		const reason = `Imported 0 of 3 audio files; left out 3 ${LEFT_OUT}`;
		expect(result).toMatchObject({ status: 'imported', filesImported: 0, reason });
		expect(result.importedFiles).toEqual([]);
		expect(queueRow('2')).toMatchObject({
			status: 'imported',
			importedPath: albumFolder,
			errorMessage: null
		});
		expect(historyOf('Release.GRP2')).toEqual([{ status: 'imported', reason }]);
	});

	it('treats the release as fine: no blocklist entry, no failure, no notification', async () => {
		await importNow('2', release(2));

		expect(testDb.db.select().from(schema.blocklist).all()).toEqual([]);
		expect(testDb.db.select().from(schema.importFailures).all()).toEqual([]);
		expect(queueRow('2').importFailed).toBeFalsy();
		expect(publishImport).not.toHaveBeenCalled();
	});

	it('tells about a second download of the release it was imported from', async () => {
		// Tagged again since: the files are no longer the ones of the release.
		for (const [name, content] of Object.entries(release(1, undefined, { bytes: 70_500 }))) {
			const track = Number(name.slice(1, 2));
			await writeFile(join(albumFolder, `0${track} - ${TITLES[track - 1]}.flac`), content);
		}

		await importNow('2', release(1), { title: 'Release.GRP1' });

		expect(await takesIn(albumFolder)).toEqual(FIRST_ON_DISK);
		expect(historyOf('Release.GRP1')).toEqual([
			{ status: 'imported', reason: null },
			{ status: 'imported', reason: expect.stringContaining(LEFT_OUT) }
		]);
	});

	it('keeps the records of its files when the second release uses their names', async () => {
		const sameNames = Object.fromEntries(
			TITLES.map((title, index) => [
				`0${index + 1} - ${title}.flac`,
				flac(2, { title, track: index + 1 })
			])
		);

		await importNow('2', sameNames);

		await expectLibraryUntouched();
	});

	it('still gets a file that is no track of the album', async () => {
		const result = await importNow('2', {
			...release(2),
			'09-hidden.flac': flac(2, { title: 'Hidden Lamp', track: 9 })
		});

		expect(result).toMatchObject({ filesImported: 1, unmatchedFiles: ['09-hidden.flac'] });
		expect(await takesIn(albumFolder)).toEqual({ ...FIRST_ON_DISK, '09-hidden.flac': 2 });
		expect(historyOf('Release.GRP2')[0].reason).toBe(
			`Imported 1 of 4 audio files; left out 3 ${LEFT_OUT}`
		);
	});

	it.each([
		{ protocol: 'usenet', source: { downloadUrl: 'http://indexer.test/2' } },
		{
			protocol: 'torrent',
			source: { infoHash: HASH, magnetUrl: `magnet:?xt=urn:btih:${HASH}` }
		}
	])('gets no second set from the artist search ($protocol)', async ({ protocol, source }) => {
		offered = {
			title: RELEASE,
			guid: 'release-2',
			protocol,
			categories: [3040],
			size: 40_000_000,
			...source
		};
		const { data } = await callHandler<{ grabbed: number }>(
			artistSearch.POST,
			'POST',
			{ missingOnly: false },
			{ auth: 'admin', params: { id: 'artist-1' } }
		);
		expect(data.grabbed).toBe(1);
		const { id, isUpgrade } = testDb.db
			.select()
			.from(schema.downloadQueue)
			.where(eq(schema.downloadQueue.title, RELEASE))
			.get()!;
		expect(isUpgrade).toBe(false);
		await writeFiles(jobFolder('2'), release(2));
		testDb.db
			.update(schema.downloadQueue)
			.set({ status: 'completed', outputPath: jobFolder('2') })
			.where(eq(schema.downloadQueue.id, id))
			.run();

		await musicImportService.importFromQueue(id);

		await expectLibraryUntouched();
	});

	it('gets no second set from a failed download that the client finishes after all', async () => {
		await addDownload('2', release(2), { protocol: 'usenet', status: 'failed' });
		inClient = [
			{
				id: 'job-2',
				hash: 'job-2',
				name: 'Release.GRP2',
				size: 1,
				progress: 1,
				status: 'completed',
				savePath: join(complete, 'music'),
				contentPath: jobFolder('2')
			} as DownloadInfo
		];
		const client = clientRow() as unknown as DownloadClient;

		// The first poll takes the row out of "failed", the second one imports it.
		for (const status of ['failed', 'completed']) {
			expect(queueRow('2').status).toBe(status);
			// @ts-expect-error - exercising the private poll directly
			await downloadMonitor.pollClient(client, instance, [queueRow('2')]);
		}

		await vi.waitFor(() => expect(queueRow('2').status).toBe('imported'), { timeout: 10_000 });
		await expectLibraryUntouched();
	});

	it('gets no second set from Retry of a download that a search had grabbed', async () => {
		await addDownload('2', release(2), {
			status: 'failed',
			errorMessage: 'Import failed',
			progress: '1'
		});

		const { status } = await callHandler(queueRetry.POST, 'POST', undefined, {
			auth: 'admin',
			params: { id: '2' }
		});

		expect(status).toBe(200);
		expect(queueRow('2').status).toBe('imported');
		await expectLibraryUntouched();
	});
});

describe('a file is the song the album has', () => {
	const ONE = { title: TITLES[0], track: 1 };

	const states: Array<{ state: string; has?: Partial<Song>; gets: Partial<Song> }> = [
		{ state: 'also when it is a little longer', gets: { seconds: 202 } },
		{ state: 'also when it is a little shorter', gets: { seconds: 198 } },
		{
			state: 'also when it is a little bigger',
			has: { seconds: 20 },
			gets: { seconds: 20, bytes: 76_000 }
		},
		{ state: 'also when its title is written another way', gets: { title: 'OPENING  BELL!' } },
		{ state: 'also when it is worse', has: { bits: 24, bytes: 100_000 }, gets: {} },
		{ state: 'also when only the library file has cover art', has: { cover: 40_000 }, gets: {} },
		{ state: 'also when the library file is big', has: { bytes: 65 * 1024 * 1024 }, gets: {} },
		{
			state: 'also when the artist and the album are written another way',
			gets: { artist: 'THE PAPER-LANTERNS', album: 'Glass harbour.' }
		},
		{
			state: 'also when both name the same recording',
			has: { recording: 'recording-1', isrc: ['ZZABC2000001', 'ZZABC2000002'] },
			gets: { recording: 'recording-1', isrc: ['ZZABC2000002', 'ZZABC2000003'] }
		},
		{
			state: 'also when only the library file names its recording',
			has: { recording: 'recording-1', isrc: ['ZZABC2000001'] },
			gets: {}
		},
		{
			state: 'also when only the downloaded file names its recording',
			gets: { recording: 'recording-1', isrc: ['ZZABC2000001'] }
		}
	];

	it.each(states)('$state', async ({ has, gets }) => {
		await importNow('1', { '01-grp1.flac': flac(1, { ...ONE, ...has }) });

		await importNow('2', { '01-grp2.flac': flac(2, { ...ONE, ...gets }) });

		expect(await takesIn(albumFolder)).toEqual({ '01 - Opening Bell.flac': 1 });
	});

	it.each([
		{ type: 'an MP3 file', has: mp3(1, 320) },
		{ type: 'an MP3 file with a variable bitrate', has: mp3(1, 320, { header: 'Xing' }) },
		{ type: 'an MP3 file that does not name its length', has: mp3(1, 320, { header: null }) }
	])('also when it is $type', async ({ has }) => {
		await importNow('1', { '01-grp1.mp3': has });

		// Not the same size: that would be taken for the file that is there.
		await importNow('2', { '01-grp2.mp3': mp3(2, 320, { cover: 100 }) });

		expect(Object.values(await takesIn(albumFolder))).toEqual([1]);
	});

	it('also when it is a WAV file', async () => {
		await importNow('1', { '01-grp1.wav': wav(1, 16_000) });

		await importNow('2', { '01-grp2.wav': wav(2) });

		expect(Object.values(await takesIn(albumFolder))).toEqual([1]);
	});

	it('also when another album has a track of that title', async () => {
		testDb.db
			.insert(schema.mediaItems)
			.values({ id: 'item-2', kind: 'album', title: 'Night Ferry' })
			.run();
		testDb.db
			.insert(schema.albums)
			.values({
				id: 'album-2',
				mediaItemId: 'item-2',
				artistId: 'artist-1',
				title: 'Night Ferry',
				rootFolderId: 'root-1'
			})
			.run();
		testDb.db
			.insert(schema.tracks)
			.values({ id: 'track-other', albumId: 'album-2', title: TITLES[0], position: 1 })
			.run();
		await importNow('1', { '01-grp1.flac': flac(1, ONE) });

		await importNow('2', { '01-grp2.flac': flac(2, ONE) });

		expect(Object.values(await takesIn(albumFolder))).toEqual([1]);
	});

	it('also when the album has disc folders', async () => {
		TITLES.forEach((title, index) => addTrack(`${title} Again`, index + 1, 2));
		const discs = (take: number) =>
			Object.fromEntries(
				[1, 2].flatMap((disc) =>
					TITLES.map((title, index) => [
						join(`CD${disc}`, `0${index + 1}-grp${take}.flac`),
						flac(take, { title: disc === 1 ? title : `${title} Again`, track: index + 1, disc })
					])
				)
			);
		await importNow('1', discs(1));
		const files = await takesIn(albumFolder);
		expect(Object.keys(files).map(dirname).sort()).toEqual([
			...Array(3).fill('CD1'),
			...Array(3).fill('CD2')
		]);

		await importNow('2', discs(2));

		expect(await takesIn(albumFolder)).toEqual(files);
	});

	it('also when the root folder is a link', async () => {
		await mkdir(join(base, 'disk'));
		await symlink(join(base, 'disk'), library);
		await importNow('1', { '01-grp1.flac': flac(1, ONE) });

		await importNow('2', { '01-grp2.flac': flac(2, ONE) });

		expect(Object.values(await takesIn(albumFolder))).toEqual([1]);
	});

	it('also when the album has a quality profile that ranks it higher', async () => {
		await importNow('1', { '01-grp1.flac': flac(1, ONE) });
		const lossless = { kind: 'lossless' as const, label: 'Lossless' };
		// The profile of every other album ranks the download higher.
		musicProfileService.create({
			name: 'A first',
			tiers: [{ ...lossless, label: '24-bit', minBitDepth: 24 }, lossless]
		});
		const { id } = musicProfileService.create({ name: 'Any lossless', tiers: [lossless] });
		testDb.db.update(schema.albums).set({ qualityProfileId: id }).run();

		await importNow('2', { '01-grp2.flac': flac(2, { ...ONE, bits: 24 }) });

		expect(Object.values(await takesIn(albumFolder))).toEqual([1]);
	});

	it('also when the album writes the part and the remaster of the song another way', async () => {
		const song = { title: 'Long Night (Part 1)', track: 1 };
		callFirstTrack('Long Night, Pt. 1 (2015 Remaster)');
		await importNow('1', { '01-grp1.flac': flac(1, song) });

		await importNow('2', { '01-grp2.flac': flac(2, song) });

		expect(Object.values(await takesIn(albumFolder))).toEqual([1]);
	});

	it('also when it is only one of the files that the track has', async () => {
		await importNow('1', { '01-grp1.flac': flac(1, { ...ONE, title: 'Intro' }) });
		await importNow('2', { '01-grp2.flac': flac(2, ONE) });
		const files = await takesIn(albumFolder);
		expect(Object.values(files).sort()).toEqual([1, 2]);
		testDb.db.delete(schema.downloadQueue).run();
		await rm(jobFolder('2'), { recursive: true });

		await importNow('2', { '01-grp3.flac': flac(3, ONE) });

		expect(await takesIn(albumFolder)).toEqual(files);
	});
});

describe('an album that has files for some of its tracks', () => {
	beforeEach(async () => {
		await importNow('1', release(1, [1, 2]));
		publishImport.mockClear();
	});

	it('gets the missing one only, and the history and the notification say so', async () => {
		await addDownload('2', release(2));
		const dryRun = await musicImportService.importFromQueueForAlbum('album-1', { dryRun: true });
		const reason = `Imported 1 of 3 audio files; left out 2 ${LEFT_OUT}`;
		expect(dryRun).toMatchObject({ filesImported: 1, reason });
		expect(historyOf('Release.GRP2')).toEqual([]);

		const result = await musicImportService.importFromQueue('2');

		expect(result).toMatchObject({ importedFiles: dryRun.importedFiles, reason });
		expect(await takesIn(albumFolder)).toEqual({ ...FIRST_ON_DISK, '03 - Glass Harbour.flac': 2 });
		expect(await recorded()).toEqual(FIRST_RECORDED);
		expect(historyOf('Release.GRP2')).toEqual([{ status: 'imported', reason }]);
		expect(publishImport).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ mediaId: 'album-1', note: reason })
		);
	});

	it('tells about a partial import of a release that the history knows already', async () => {
		await importNow('2', release(2, [1, 2]), { title: 'Release.GRP1' });
		testDb.db.delete(schema.downloadQueue).run();

		await importNow('2', release(2), {
			title: 'Release.GRP1',
			addedAt: '2020-01-03T00:00:00.000Z'
		});

		expect(historyOf('Release.GRP1').map(({ reason }) => reason)).toEqual([
			null,
			`Imported 0 of 2 audio files; left out 2 ${LEFT_OUT}`,
			`Imported 1 of 3 audio files; left out 2 ${LEFT_OUT}`
		]);
	});

	it('gets the whole release later, and the history says so', async () => {
		await importNow('2', release(2));
		await rm(albumFolder, { recursive: true });
		testDb.db.delete(schema.trackFiles).run();
		testDb.db.delete(schema.downloadQueue).run();
		publishImport.mockClear();

		await importNow('2', release(2), { isAutomatic: false, addedAt: '2020-01-03T00:00:00.000Z' });

		expect(Object.values(await takesIn(albumFolder))).toEqual([2, 2, 2]);
		expect(historyOf('Release.GRP2')).toEqual([
			{ status: 'imported', reason: expect.stringContaining(LEFT_OUT) },
			{ status: 'imported', reason: null }
		]);
		expect(publishImport).toHaveBeenCalledOnce();
	});

	it('ends the same way when the import is repeated', async () => {
		await importNow('2', release(2));
		const before = [await takesIn(albumFolder), await recorded(), historyOf('Release.GRP2')];
		testDb.db.update(schema.downloadQueue).set({ status: 'completed' }).run();

		await musicImportService.importFromQueue('1');
		await musicImportService.importFromQueue('2');

		expect([await takesIn(albumFolder), await recorded(), historyOf('Release.GRP2')]).toEqual(
			before
		);
	});
});

describe('where the left-out files stay', () => {
	beforeEach(async () => {
		await importNow('1', release(1));
	});

	it('keeps the whole folder of a usenet download, the only place that has them', async () => {
		await setFileManagementSettings(fileManagementSchema.parse({ importMode: 'move' }));

		await importNow('2', release(2), { protocol: 'usenet' });

		expect(await takesIn(jobFolder('2'))).toEqual({
			'01-grp2.flac': 2,
			'02-grp2.flac': 2,
			'03-grp2.flac': 2
		});
	});
});

/**
 * What is left out of a debrid download is gone with its staging folder, and
 * its release cannot be picked again while its row exists.
 */
describe('a release from a debrid provider is imported whole, as before', () => {
	const candidate = {
		title: RELEASE,
		guid: 'release-2',
		protocol: 'torrent',
		infoHash: HASH,
		magnetUrl: `magnet:?xt=urn:btih:${HASH}`
	} as MusicReleaseCandidate;
	const grab = async (isAutomatic?: boolean) => {
		const options = { candidate, isAutomatic, acquisitionProtocol: 'debrid' as const };
		return (await musicGrabService.grabAlbum('album-1', options)).queueId!;
	};

	/** What the poll does once the provider has the files. */
	async function finish(id: string) {
		const outputPath = join(library, '.cinephage-debrid', id);
		await writeFiles(outputPath, release(2));
		testDb.db
			.update(schema.downloadQueue)
			.set({ status: 'completed', outputPath })
			.where(eq(schema.downloadQueue.id, id))
			.run();
		await musicImportService.importFromQueue(id);
		await expect(access(outputPath)).rejects.toThrow();
	}
	const added = async () =>
		Object.values(await takesIn(albumFolder)).filter((take) => take === 2).length;

	beforeEach(async () => {
		await importNow('1', release(1));
	});

	it('when a search took it, and a person who picks it then is refused', async () => {
		await finish(await grab(true));

		await expect(grab()).rejects.toThrow('was already imported');
		expect(await added()).toBe(3);
		expect(historyOf(RELEASE)).toEqual([{ status: 'imported', reason: null }]);
	});

	it('when a person picks it after a search did not learn what became of it', async () => {
		vi.spyOn(debrid, 'submit').mockRejectedValue(
			new DebridError({
				kind: 'ambiguous_submission',
				provider: 'realdebrid',
				operation: 'submit',
				retryable: false,
				redactedMessage: 'No answer'
			})
		);
		await expect(grab(true)).rejects.toThrow('[ambiguous_submission]');
		atProvider = 'provider-2';

		await finish(await grab());

		expect(await added()).toBe(3);
	});
});

/**
 * What must not change: every file of the second download ends up in the
 * library, whatever the first one brought. These pass without the change too.
 */
describe('a file that may be something else is imported as before', () => {
	const ONE = TITLES[0];

	const states: Array<{
		state: string;
		/** The files the library has, by the album's first download. */
		has?: Song[];
		gets: Song[];
		tracks?: Array<[title: string, track: number, disc: number]>;
		/** What the album calls its first track. */
		called?: string;
		row?: Partial<typeof schema.downloadQueue.$inferInsert>;
		folder?: string;
	}> = [
		{
			state: 'the release was picked by hand',
			gets: [{ title: ONE, track: 1 }],
			row: { isAutomatic: false }
		},
		{
			state: 'the second disc, without disc numbers in the tags',
			has: TITLES.map((title, index) => ({ title, track: index + 1 })),
			gets: [
				{ title: 'Night Ferry', track: 1 },
				{ title: 'Tidewater', track: 2 },
				{ title: 'Low Lamps', track: 3 }
			],
			tracks: [
				['Night Ferry', 1, 2],
				['Tidewater', 2, 2],
				['Low Lamps', 3, 2]
			],
			folder: 'CD2'
		},
		{
			state: 'the second disc with one song more, without disc numbers in the tags',
			has: TITLES.map((title, index) => ({ title, track: index + 1 })),
			gets: [
				{ title: 'Night Ferry', track: 1 },
				{ title: 'Tidewater', track: 2 },
				{ title: 'Low Lamps', track: 3 },
				{ title: 'Last Boat', track: 4 }
			],
			tracks: [
				['Night Ferry', 1, 2],
				['Tidewater', 2, 2],
				['Low Lamps', 3, 2],
				['Last Boat', 4, 2]
			],
			folder: 'CD2'
		},
		{
			state: 'a second disc with the titles of the first one',
			gets: [{ title: ONE, track: 1 }],
			tracks: [[ONE, 1, 2]],
			folder: 'CD2'
		},
		{
			state: 'a second disc whose titles add a note to the ones of the first',
			gets: [{ title: ONE, track: 1 }],
			tracks: [[`${ONE} (Mono)`, 1, 2]],
			folder: 'CD2'
		},
		{
			state: 'one song of the album with the number another release gives it',
			has: [
				{ title: ONE, track: 1 },
				{ title: TITLES[1], track: 2 }
			],
			gets: [{ title: TITLES[2], track: 1 }]
		},
		{
			state: 'an edition that opens with an intro',
			has: TITLES.map((title, index) => ({ title, track: index + 1 })),
			gets: ['Intro', ...TITLES].map((title, index) => ({ title, track: index + 1 }))
		},
		{
			state: 'the other part of a song in two parts, with the number of the first',
			has: [{ title: 'Long Night (Part 1)', track: 1 }],
			gets: [{ title: 'Long Night (Part 2)', track: 1 }],
			called: 'Long Night, Pt. 1 (2015 Remaster)'
		},
		{
			state: 'a song that the album has as a remaster too',
			gets: [{ title: ONE, track: 1 }],
			tracks: [[`${ONE} (2015 Remaster)`, 4, 1]]
		},
		{
			state: 'a remaster of a song that the album has in both versions',
			gets: [{ title: `${ONE} (2015 Remaster)`, track: 1 }],
			tracks: [[`${ONE} (2015 Remaster)`, 4, 1]]
		},
		{ state: 'no title tag', gets: [{ title: null, track: 1 }] },
		{ state: 'a title tag that names no song', gets: [{ title: 'Track 1', track: 1 }] },
		{
			state: 'a title that names no song, in the tags of both files',
			has: [{ title: 'Track 1', track: 1 }],
			gets: [{ title: 'Track 1', track: 1 }],
			called: 'Track 1'
		},
		{
			state: 'a title in the tags of neither file',
			has: [{ title: null, track: 1 }],
			gets: [{ title: null, track: 1 }]
		},
		{
			state: 'a library file without a title tag',
			has: [{ title: null, track: 1 }],
			gets: [{ title: ONE, track: 1 }]
		},
		{
			state: 'a library file that is another song than its track',
			has: [{ title: 'Intro', track: 1 }],
			gets: [{ title: ONE, track: 1 }]
		},
		{
			state: 'a file that is the same song as the library file, but not as its track',
			has: [{ title: 'Intro', track: 1 }],
			gets: [{ title: 'Intro', track: 1 }]
		},
		{
			state: 'a file that is the same song as the library file, but another track',
			has: [{ title: TITLES[1], track: 1 }],
			gets: [{ title: TITLES[1], track: 1 }]
		},
		{ state: 'a live version, by the title', gets: [{ title: `${ONE} (Live)`, track: 1 }] },
		{
			state: 'an instrumental release, by the name of the album',
			gets: [{ title: ONE, track: 1, album: 'Glass Harbour (Instrumentals)' }]
		},
		{
			state: 'the song by another band, by the artist',
			has: [{ title: ONE, track: 1, artist: 'The Paper Lanterns Tribute Band' }],
			gets: [{ title: ONE, track: 1 }]
		},
		{
			state: 'no artist tag in the library file',
			has: [{ title: ONE, track: 1, artist: null }],
			gets: [{ title: ONE, track: 1 }]
		},
		{ state: 'no artist tag', gets: [{ title: ONE, track: 1, artist: null }] },
		{
			state: 'no artist tag in either file',
			has: [{ title: ONE, track: 1, artist: null }],
			gets: [{ title: ONE, track: 1, artist: null }]
		},
		{
			state: 'no album tag in the library file',
			has: [{ title: ONE, track: 1, album: null }],
			gets: [{ title: ONE, track: 1 }]
		},
		{ state: 'no album tag', gets: [{ title: ONE, track: 1, album: null }] },
		{
			state: 'no album tag in either file',
			has: [{ title: ONE, track: 1, album: null }],
			gets: [{ title: ONE, track: 1, album: null }]
		},
		{
			state: 'a clean version of an explicit one, by the ISRC',
			has: [{ title: ONE, track: 1, isrc: ['ZZABC2000001'] }],
			gets: [{ title: ONE, track: 1, isrc: ['ZZABC2000002'] }]
		},
		{
			state: 'another recording, by its MusicBrainz id',
			has: [{ title: ONE, track: 1, recording: 'recording-1' }],
			gets: [{ title: ONE, track: 1, recording: 'recording-2' }]
		},
		{ state: 'a longer version', gets: [{ title: ONE, track: 1, seconds: 203 }] },
		{ state: 'a shorter version', gets: [{ title: ONE, track: 1, seconds: 197 }] },
		{ state: 'an unknown length', gets: [{ title: ONE, track: 1, seconds: 0 }] },
		{
			state: 'an unknown length on both sides',
			has: [{ title: ONE, track: 1, seconds: 0 }],
			gets: [{ title: ONE, track: 1, seconds: 0 }]
		},
		{
			state: 'a stereo version of a surround file',
			has: [{ title: ONE, track: 1, channels: 6 }],
			gets: [{ title: ONE, track: 1 }]
		},
		{ state: 'a better file', gets: [{ title: ONE, track: 1, bits: 24 }] },
		{
			state: 'a better file of a debrid download that is not recorded as an upgrade',
			gets: [{ title: ONE, track: 1, bits: 24 }],
			row: { protocol: 'debrid' }
		},
		{
			state: 'a much bigger file on the same rung',
			gets: [{ title: ONE, track: 1, bytes: 90_000 }]
		},
		{
			state: 'a whole file for one with cover art that lost 40 % of its audio',
			has: [{ title: ONE, track: 1, bytes: 60_000, cutOff: true, cover: 40_000 }],
			gets: [{ title: ONE, track: 1, bytes: 100_000 }]
		},
		{
			state: 'a whole file for one with cover art that lost 90 % of its audio',
			has: [{ title: ONE, track: 1, bytes: 10_000, cutOff: true, cover: 90_000 }],
			gets: [{ title: ONE, track: 1, bytes: 100_000 }]
		},
		{
			state: 'a whole file for a better one that lost 40 % of its audio',
			has: [{ title: ONE, track: 1, bits: 24, bytes: 120_000, cutOff: true }],
			gets: [{ title: ONE, track: 1, bytes: 100_000 }]
		},
		{
			state: 'a whole file for one that has the frame before its last one, but not that one',
			has: [{ title: ONE, track: 1, cutOff: true }],
			gets: [{ title: ONE, track: 1 }]
		},
		{
			state: 'a file with much cover art',
			gets: [{ title: ONE, track: 1, cover: 40_000 }]
		}
	];

	it.each(states)('$state', async ({ has, gets, tracks = [], called, row, folder = '' }) => {
		for (const track of tracks) addTrack(...track);
		if (called) callFirstTrack(called);
		const files = (take: number, songs: Song[], into = '') =>
			Object.fromEntries(
				songs.map((song, index) => [join(into, `${index}-grp${take}.flac`), flac(take, song)])
			);
		await importNow('1', files(1, has ?? [{ title: ONE, track: 1 }]));
		const before = Object.values(await takesIn(albumFolder)).length;

		await importNow('2', files(2, gets, folder), row);

		const takes = Object.values(await takesIn(albumFolder));
		expect(takes.filter((take) => take === 1)).toHaveLength(before);
		expect(takes.filter((take) => take === 2)).toHaveLength(gets.length);
		expect(historyOf('Release.GRP2')).toEqual([{ status: 'imported', reason: null }]);
	});
});

describe('a track that only seems to have its song (as before)', () => {
	const second = release(2, [1]);

	it.each([
		{
			state: 'has a lower bitrate and cover art',
			has: mp3(1, 256, { cover: 200_000 }),
			gets: mp3(2, 320)
		},
		{
			state: 'lost half of its audio and has cover art',
			has: mp3(1, 320, { cover: 500_000, kept: 0.5 }),
			gets: mp3(2, 320)
		},
		{
			state: 'lost half of its audio and has a better bitrate',
			has: mp3(1, 320, { kept: 0.5 }),
			gets: mp3(2, 128)
		},
		{
			state: 'lost half of its audio and has a better variable bitrate',
			has: mp3(1, 320, { kept: 0.5, header: 'Xing with a quality' }),
			gets: mp3(2, 128)
		},
		{
			state: 'lost half of its audio, has a better bitrate and is from another encoder',
			has: mp3(1, 320, { kept: 0.5, header: 'VBRI' }),
			gets: mp3(2, 128)
		},
		{
			state: 'lost a little more than its last second',
			has: mp3(1, 320, { kept: 0.93 }),
			gets: mp3(2, 320)
		},
		{
			state: 'lost some of its audio in the middle',
			has: mp3(1, 320).fill(0, 400_000, 480_000),
			gets: mp3(2, 320, { cover: 100 })
		},
		{
			state: 'names a better bitrate than it has',
			has: mp3(1, 128, { cover: 300_000, header: 'Xing', start: 320 }),
			gets: mp3(2, 256)
		},
		{
			state: 'is worse than the download, which names a lower bitrate than it has',
			has: mp3(1, 128, { cover: 300_000 }),
			gets: mp3(2, 256, { header: 'Xing', start: 128 })
		},
		{
			// The run is short and behind the tags, where the reader gets over it
			// quickly and counts all the audio: only the guard has it imported.
			state: 'has a long run of 0xff bytes, which the tag reader is slow to read',
			has: ((file) =>
				Buffer.concat([
					file.subarray(0, id3().length),
					Buffer.alloc(8192, 0xff),
					file.subarray(id3().length)
				]))(mp3(1, 320)),
			gets: mp3(2, 320)
		},
		{
			state: 'is whole and the downloaded one lost half of its audio',
			has: mp3(1, 320),
			gets: mp3(2, 320, { kept: 0.5 })
		}
	])('gets it when its MP3 file $state', async ({ has, gets }) => {
		await importNow('1', { '01-grp1.mp3': has });

		await importNow('2', { '01-grp2.mp3': gets });

		expect(Object.values(await takesIn(albumFolder)).sort()).toEqual([1, 2]);
	});

	it('gets it when its MP3 file is too big to have its frames counted', async () => {
		await importNow('1', { '01-grp1.mp3': mp3(1, 320) });
		await fs.truncate(join(albumFolder, '01 - Opening Bell.mp3'), 65 * 1024 * 1024);

		const result = await importNow('2', { '01-grp2.mp3': mp3(2, 320) });

		expect(result).toMatchObject({ filesImported: 1 });
	});

	it('gets it when its MP3 file cannot be read to its end', async () => {
		await importNow('1', { '01-grp1.mp3': mp3(1, 320) });
		const realRead = fs.readFile;
		const read = vi.spyOn(fs, 'readFile').mockImplementation(async (file, options) => {
			if (file === join(albumFolder, '01 - Opening Bell.mp3')) throw new Error('EIO: i/o error');
			return realRead(file, options);
		});

		await importNow('2', { '01-grp2.mp3': mp3(2, 320, { cover: 100 }) });
		read.mockRestore();

		expect(Object.values(await takesIn(albumFolder)).sort()).toEqual([1, 2]);
	});

	it('gets it when its WAV file lost half of its audio and has a better quality', async () => {
		const whole = wav(1, 16_000);
		await importNow('1', { '01-grp1.wav': whole.subarray(0, whole.length / 2) as Buffer });

		await importNow('2', { '01-grp2.wav': wav(2) });

		expect(Object.values(await takesIn(albumFolder)).sort()).toEqual([1, 2]);
	});

	const real = { title: TITLES[0], track: 1, seconds: 20 };
	it.each([
		{ files: 'an .ape and an .ape', has: { ape: ape(1) }, gets: { ape: ape(2) } },
		{ files: 'a .wv and a .wv', has: { wv: wavPack(1) }, gets: { wv: wavPack(2) } },
		{
			files: 'a .flac and an .ape',
			has: { flac: flac(1, { ...real, bytes: 90_000 }) },
			gets: { ape: ape(2) }
		},
		{ files: 'an .ape and an .mp3', has: { ape: ape(1, 400_000) }, gets: { mp3: mp3(2, 128) } },
		{
			files: 'an MP3 file named .flac and a .flac',
			has: { flac: mp3(1, 320) },
			gets: { flac: flac(2, { ...real, bytes: 850_000 }) }
		},
		{
			files: 'a .flac and an MP3 file named .flac',
			has: { flac: flac(1, { ...real, bytes: 850_000 }) },
			gets: { flac: mp3(2, 320) }
		}
	])('gets it when one of the files has no rung or a wrong one: $files', async (state) => {
		// Of a profile that ranks no MP3 file.
		const tiers = [{ kind: 'lossless' as const, label: 'Lossless' }];
		const { id } = musicProfileService.create({ name: 'Lossless only', tiers });
		testDb.db.update(schema.albums).set({ qualityProfileId: id }).run();
		const [[has, library], [gets, download]] = [state.has, state.gets].map(
			(files) => Object.entries(files)[0]
		);
		await importNow('1', { [`01-grp1.${has}`]: library });

		await importNow('2', { [`01-grp2.${gets}`]: download });

		expect(Object.values(await takesIn(albumFolder)).sort()).toEqual([1, 2]);
	});

	it('gets it when only another track of the album has a file with that song', async () => {
		await importNow('1', release(1, [1, 2]));
		// A person linked the file to the track it does not belong to.
		testDb.db.update(schema.trackFiles).set({ trackId: 'track-1-2' }).run();

		await importNow('2', second);

		expect(Object.values(await takesIn(albumFolder)).sort()).toEqual([1, 1, 2]);
	});

	/** A library file as a scan finds it. */
	async function scanned(name: string, content: Buffer) {
		await writeFiles(albumFolder, { [name]: content });
		await musicImportService.adoptFolder('album-1', albumFolder);
		testDb.db
			.update(schema.albums)
			.set({ path: albumFolder })
			.where(eq(schema.albums.id, 'album-1'))
			.run();
	}

	it('gets it when the file is gone from the disk', async () => {
		await importNow('1', release(1));
		await rm(join(albumFolder, '01 - Opening Bell.flac'));

		await importNow('2', second);

		expect(await takesIn(albumFolder)).toEqual({ ...FIRST_ON_DISK, '01 - Opening Bell.flac': 2 });
	});

	it.each([
		{ kept: 0.99, take: 2, from: 'this very download' },
		{ kept: 0.5, take: 2, from: 'this very download' },
		{ kept: 0.99, take: 1, from: 'another download' },
		{ kept: 0.5, take: 1, from: 'another download' }
	])('gets it when a stopped import left $kept of it, from $from', async ({ kept, take }) => {
		const whole = flac(take, { title: TITLES[0], track: 1, bytes: 200_000 });
		await scanned(
			'01 - Opening Bell.flac',
			whole.subarray(0, Math.round(whole.length * kept)) as Buffer
		);

		await importNow('2', {
			'01-grp2.flac': flac(2, { title: TITLES[0], track: 1, bytes: 200_000 })
		});

		const sizes = await Promise.all(
			(await readdir(albumFolder)).map(
				async (name) => (await readFile(join(albumFolder, name))).length
			)
		);
		expect(sizes).toHaveLength(2);
		expect(Math.max(...sizes)).toBe(whole.length);
	});

	it.each([
		{ type: 'wav', whole: wav(2) },
		{ type: 'mp3', whole: mp3(2, 320, { header: null }) }
	])(
		'gets it when a stopped import of this .$type left all but the last second',
		async ({ type, whole }) => {
			const kept = Math.round(whole.length * 0.95);
			await scanned(`01 - Opening Bell.${type}`, whole.subarray(0, kept) as Buffer);

			const result = await importNow('2', { [`01-grp2.${type}`]: whole });

			expect(result).toMatchObject({ filesImported: 1 });
		}
	);

	it.each([
		{ type: 'flac', has: flac(1, { title: TITLES[0], track: 1 }), gets: second },
		// A WAV file is read to its end only when it is smaller than the download.
		{
			type: 'wav',
			has: wav(1),
			gets: { '01-grp2.wav': Buffer.concat([wav(2), Buffer.alloc(100, 2)]) }
		}
	])('gets it when the end of the library file cannot be read ($type)', async (state) => {
		const name = `01 - Opening Bell.${state.type}`;
		await importNow('1', { [`01-grp1.${state.type}`]: state.has });
		const realOpen = fs.open;
		let failed = 0;
		const open = vi.spyOn(fs, 'open').mockImplementation(async (file, flags) => {
			const handle = await realOpen(file, flags);
			if (file !== join(albumFolder, name)) return handle;
			const read = handle.read.bind(handle) as (...at: unknown[]) => Promise<unknown>;
			// Its tags are readable: only a long read past its beginning meets the bad spot.
			const readOrFail = async (...at: unknown[]) => {
				if (Number(at[2]) < 1000 || Number(at[3]) < 1000) return read(...at);
				failed++;
				throw new Error('EIO: i/o error, read');
			};
			return Object.assign(handle, { read: readOrFail });
		});

		await importNow('2', state.gets);
		open.mockRestore();

		expect(failed).toBe(1);
		expect(Object.values(await takesIn(albumFolder)).sort()).toEqual([1, 2]);
	});

	it.each([
		{ damaged: 'library file', first: true, next: false },
		{ damaged: 'downloaded file', first: false, next: true },
		{ damaged: 'library file and the downloaded one', first: true, next: true }
	])('gets it when the tags of the $damaged cannot be read', async ({ first, next }) => {
		const file = (take: number, damaged: boolean) => ({
			[`01-grp${take}.flac`]: damaged
				? Buffer.alloc(70_000 + take * 100, take)
				: flac(take, { title: TITLES[0], track: 1 })
		});
		await importNow('1', file(1, first));

		await importNow('2', file(2, next));

		expect(Object.values(await takesIn(albumFolder)).sort()).toEqual([1, 2]);
		expect(historyOf('Release.GRP2')).toEqual([{ status: 'imported', reason: null }]);
	});

	it('gets it when neither file holds audio, whatever their tags say', async () => {
		await importNow('1', { '01-grp1.m4a': m4aWithoutAudio(1, TITLES[0]) });

		await importNow('2', { '01-grp2.m4a': m4aWithoutAudio(2, TITLES[0]) });

		expect(Object.values(await takesIn(albumFolder)).sort()).toEqual([1, 2]);
	});

	/** Whether the library has the song of a download that is the very file it has. */
	async function hasOwnFile(name: string, content: Buffer, read: Partial<TaggedAudioFile> = {}) {
		await scanned(name, content);
		const file = await readAudioTags(join(albumFolder, name), name, name, content.length);
		return libraryHasSong(
			{ ...file, ...read },
			'track-1-1',
			[{ id: 'track-1-1', title: TITLES[0] }],
			{ root: library, folder: albumFolder },
			musicProfileService.resolveForAlbum('album-1')
		);
	}

	it('gets it when the library file alone holds no audio', async () => {
		const silent = m4aWithoutAudio(1, TITLES[0]);
		expect(await hasOwnFile('01 - Opening Bell.m4a', silent)).toBe(false);
	});

	it('gets it when the downloaded file alone holds no audio, or audio of unknown size', async () => {
		const sound = flac(1, { title: TITLES[0], track: 1 });
		const has = (read?: Partial<TaggedAudioFile>) =>
			hasOwnFile('01 - Opening Bell.flac', sound, read);
		expect(await has()).toBe(true);
		expect(await has({ unreadable: true })).toBe(false);
		expect(await has({ bitrateKbps: null })).toBe(false);
	});

	it('gets it when the reader finds no audio in the library file, whatever else it says', async () => {
		await importNow('1', { '01-grp1.flac': flac(1, { title: TITLES[0], track: 1 }) });
		const inLibrary = join(albumFolder, '01 - Opening Bell.flac');
		const real = await vi.importActual<typeof import('music-metadata')>('music-metadata');
		vi.mocked(parseFile).mockImplementation(async (file, options) => {
			const metadata = await real.parseFile(file, options);
			if (file !== inLibrary) return metadata;
			return { ...metadata, format: { ...metadata.format, hasAudio: false } };
		});

		await importNow('2', { '01-grp2.flac': flac(2, { title: TITLES[0], track: 1 }) });
		vi.mocked(parseFile).mockImplementation(real.parseFile);

		expect(Object.values(await takesIn(albumFolder)).sort()).toEqual([1, 2]);
	});

	it('gets it in place of its stream shortcut', async () => {
		await writeFiles(albumFolder, {
			'01 - Opening Bell.strm': Buffer.from('http://localhost/1\n')
		});
		testDb.db
			.insert(schema.trackFiles)
			.values({
				albumId: 'album-1',
				trackId: 'track-1-1',
				relativePath: '01 - Opening Bell.strm'
			})
			.run();
		testDb.db.update(schema.albums).set({ path: albumFolder, streamSource: 'example' }).run();

		await importNow('2', second);

		expect(await takesIn(albumFolder)).toEqual({ '01 - Opening Bell.flac': 2 });
	});

	it('gets it when the library file is a link into a download', async () => {
		const [content] = Object.values(second);
		await writeFiles(jobFolder('2'), { '01-grp2.flac': content });
		await mkdir(albumFolder, { recursive: true });
		await symlink(join(jobFolder('2'), '01-grp2.flac'), join(albumFolder, 'linked.flac'));
		await musicImportService.adoptFolder('album-1', albumFolder);

		await importNow('2', second);
		// The client removes the download once it is done with it.
		await rm(jobFolder('2'), { recursive: true });
		await rm(join(albumFolder, 'linked.flac'));

		expect(await takesIn(albumFolder)).toEqual({ '01 - Opening Bell.flac': 2 });
	});

	const inAlbum = join('Glass Harbour (2020)', 'bell.flac');
	it.each([
		{ linked: 'artist', link: () => dirname(albumFolder), target: inAlbum, linkedAs: 'bell.flac' },
		{ linked: 'album', link: () => albumFolder, target: 'bell.flac', linkedAs: 'bell.flac' },
		{
			linked: 'disc',
			link: () => join(albumFolder, 'CD1'),
			target: 'bell.flac',
			linkedAs: join('CD1', 'bell.flac')
		}
	])('gets it when the $linked folder is a link into a download', async (state) => {
		await writeFiles(jobFolder('1'), { [state.target]: flac(1, { title: TITLES[0], track: 1 }) });
		await mkdir(dirname(state.link()), { recursive: true });
		await symlink(jobFolder('1'), state.link());
		testDb.db
			.insert(schema.trackFiles)
			.values({ albumId: 'album-1', trackId: 'track-1-1', relativePath: state.linkedAs })
			.run();
		testDb.db.update(schema.albums).set({ path: albumFolder, hasFile: true }).run();

		expect(await importNow('2', second)).toMatchObject({ filesImported: 1 });
	});

	it('gets it when the album moves to its root folder with this import', async () => {
		await importNow('1', release(1));
		const outside = join(base, 'elsewhere', 'Glass Harbour');
		await mkdir(dirname(outside), { recursive: true });
		await rename(albumFolder, outside);
		testDb.db.update(schema.albums).set({ path: outside }).run();

		await importNow('2', release(2));

		expect(await takesIn(albumFolder)).toEqual({
			'01 - Opening Bell.flac': 2,
			'02 - Paper Boats.flac': 2,
			'03 - Glass Harbour.flac': 2
		});
		expect(await takesIn(outside)).toEqual(FIRST_ON_DISK);
	});
});

describe('an album with a worse file among its files', () => {
	beforeEach(async () => {
		await importNow('1', {
			...release(1, [1]),
			...release(1, [2, 3], { bits: 24, bytes: 100_000 })
		});
	});

	const better = release(2, [1, 2, 3], { bits: 24, bytes: 100_100 });

	it('gets the better file for that track, and no second file for the others', async () => {
		await importNow('2', better);

		expect(await takesIn(albumFolder)).toEqual({ ...FIRST_ON_DISK, '01-grp2.flac': 2 });
	});

	it('has the worse file replaced by an upgrade, as before', async () => {
		await importNow('2', better, { isUpgrade: true });

		expect(await takesIn(albumFolder)).toEqual({
			...FIRST_ON_DISK,
			'01 - Opening Bell.flac': 2
		});
		expect(historyOf('Release.GRP2')).toEqual([{ status: 'imported', reason: null }]);
	});
});

describe('imports that never leave a file out', () => {
	it('takes every file of a folder that a person imports', async () => {
		await importNow('1', release(1));
		await writeFiles(jobFolder('2'), release(2));

		const result = await musicImportService.importFolder('album-1', jobFolder('2'));

		expect(result.filesImported).toBe(3);
		expect(Object.values(await takesIn(albumFolder)).filter((take) => take === 2)).toHaveLength(3);
	});

	it('removes the usenet folder when an import finds its own files in the library', async () => {
		await setFileManagementSettings(fileManagementSchema.parse({ importMode: 'move' }));
		await importNow('1', release(1));

		await importNow('2', release(1), { protocol: 'usenet' });

		await expect(access(jobFolder('2'))).rejects.toThrow();
		await expectLibraryUntouched();
	});
});

const candidates = {
	usenet: { downloadUrl: 'http://indexer.test/2' },
	torrent: { infoHash: HASH, magnetUrl: `magnet:?xt=urn:btih:${HASH}` },
	soulseek: {}
};

/** Grabs `RELEASE` for the album and returns the id of its queue row. */
async function grabRelease(protocol: keyof typeof candidates, isAutomatic?: boolean) {
	vi.spyOn(soulseekSearchService, 'resolveRequest').mockResolvedValue({
		username: 'peer',
		files: [],
		directory: 'Glass Harbour'
	});
	const candidate = { title: RELEASE, guid: 'release-2', protocol, ...candidates[protocol] };
	const { queueId } = await musicGrabService.grabAlbum('album-1', {
		candidate: candidate as MusicReleaseCandidate,
		isAutomatic
	});
	return queueId!;
}

/** A search took the release for an album that has its songs, so they were left out. */
describe('a person who picks a release that a search took gets all of it', () => {
	async function finish(id: string) {
		await writeFiles(jobFolder('2'), release(2));
		testDb.db
			.update(schema.downloadQueue)
			.set({ status: 'completed', outputPath: jobFolder('2') })
			.where(eq(schema.downloadQueue.id, id))
			.run();
		await musicImportService.importFromQueue(id);
	}
	const added = async () =>
		Object.values(await takesIn(albumFolder)).filter((take) => take === 2).length;
	const seeding = [{ id: HASH, hash: HASH, status: 'seeding', progress: 1 } as DownloadInfo];

	beforeEach(async () => {
		await importNow('1', release(1));
	});

	it.each(['usenet', 'torrent', 'soulseek'] as const)(
		'when it was imported (%s)',
		async (protocol) => {
			await finish(await grabRelease(protocol, true));
			expect(await added()).toBe(0);

			await finish(await grabRelease(protocol));

			expect(await added()).toBe(3);
		}
	);

	it('when the client still seeds it', async () => {
		await finish(await grabRelease('torrent', true));
		inClient = seeding;

		await finish(await grabRelease('torrent'));

		expect(await added()).toBe(3);
	});

	it('and leaves the client the seed rules that the torrent was added with', async () => {
		testDb.db.update(schema.downloadClients).set({ seedTimeLimit: 95 }).run();
		const goalOf = (id: string) =>
			testDb.db
				.select({ seedTimeGoal: schema.downloadQueue.seedTimeGoal })
				.from(schema.downloadQueue)
				.where(eq(schema.downloadQueue.id, id))
				.get();
		const searched = await grabRelease('torrent', true);
		await finish(searched);
		inClient = seeding;

		const picked = await grabRelease('torrent');

		expect(goalOf(searched)).toEqual({ seedTimeGoal: 95 });
		expect(goalOf(picked)).toEqual({ seedTimeGoal: null });
	});

	it.each(['usenet', 'torrent', 'soulseek'] as const)('when it failed (%s)', async (protocol) => {
		const failed = await grabRelease(protocol, true);
		await downloadMonitor.markFailed(failed, 'Import failed');

		await finish(await grabRelease(protocol));

		expect(await added()).toBe(3);
	});

	it('when it is on its way, which refuses the pick', async () => {
		const id = await grabRelease('torrent', true);

		await expect(grabRelease('torrent')).rejects.toThrow('already has a download in flight');
		await finish(id);

		expect(await added()).toBe(3);
	});

	it('when it is being imported, which refuses the first pick', async () => {
		const id = await grabRelease('torrent', true);
		const importer = musicImportService as unknown as {
			applyTrackNames: (...args: unknown[]) => Promise<void>;
		};
		const applyTrackNames = importer.applyTrackNames.bind(musicImportService);
		let pick: unknown;
		// The import has begun: it has read its row and the tags of the files.
		vi.spyOn(importer, 'applyTrackNames').mockImplementationOnce(async (...args) => {
			await applyTrackNames(...args);
			pick = await grabRelease('torrent').catch((error: unknown) => error);
		});
		await finish(id);
		expect(pick).toMatchObject({ message: 'This album already has a download in flight' });
		expect(await added()).toBe(0);
		expect(queueRow(id)).toMatchObject({ status: 'imported', isAutomatic: true });
		inClient = seeding;

		await finish(await grabRelease('torrent'));

		expect(await added()).toBe(3);
	});

	it('when the client reports its hash in capitals', async () => {
		await finish(await grabRelease('torrent', true));
		const hash = HASH.toUpperCase();
		inClient = [{ ...seeding[0], id: hash, hash }];

		await finish(await grabRelease('torrent'));

		expect(await added()).toBe(3);
	});

	it('when both add the torrent at the same moment', async () => {
		const [id, picked] = await Promise.all([grabRelease('torrent', true), grabRelease('torrent')]);
		expect(picked).toBe(id);

		await finish(id);

		expect(await added()).toBe(3);
	});

	it('but a second search does not, whatever the first one did', async () => {
		const id = await grabRelease('torrent', true);
		await expect(grabRelease('torrent', true)).rejects.toThrow('already has a download in flight');
		await finish(id);
		inClient = seeding;

		await expect(grabRelease('torrent', true)).rejects.toThrow('Torrent already exists');
		expect(await added()).toBe(0);
	});

	it.each([
		{ torrent: 'that nothing here knows', row: undefined },
		{ torrent: 'that a person took', row: { isAutomatic: false } },
		{ torrent: 'that an upgrade took', row: { isUpgrade: true } },
		{ torrent: 'of another album', row: { mediaItemId: 'item-2' } },
		{ torrent: 'that was never imported', row: { status: 'failed' } }
	])('but is refused a torrent in the client $torrent (as before)', async ({ row }) => {
		testDb.db
			.insert(schema.mediaItems)
			.values({ id: 'item-2', kind: 'album', title: 'Night Ferry' })
			.run();
		if (row) await addDownload('2', {}, { status: 'imported', infoHash: HASH, ...row });
		inClient = seeding;

		await expect(grabRelease('torrent')).rejects.toThrow('Torrent already exists');
	});
});

describe('the queue row of an album grab', () => {
	const grab = async (...options: Parameters<typeof grabRelease>) =>
		queueRow(await grabRelease(...options));

	describe.each(['usenet', 'torrent', 'soulseek'] as const)('%s', (protocol) => {
		it('says that a search took the release', async () => {
			expect((await grab(protocol, true)).isAutomatic).toBe(true);
		});

		it('says that a person picked the release', async () => {
			expect((await grab(protocol)).isAutomatic).toBe(false);
		});

		it('is written although a person removed this download a moment ago (as before)', async () => {
			const now = new Date().toISOString();
			testDb.db.delete(schema.downloadQueueTombstones).run();
			testDb.db
				.insert(schema.downloadQueueTombstones)
				.values({
					id: 'tombstone-1',
					downloadClientId: 'client-1',
					protocol,
					remoteId: protocol === 'torrent' ? HASH : 'job-2',
					suppressedUntil: new Date(Date.now() + 3_600_000).toISOString(),
					lastSeenAt: now,
					createdAt: now,
					updatedAt: now
				})
				.run();

			// The client has the download by then, so without a row nothing would track it.
			expect((await grab(protocol, true)).status).toBe('queued');
		});
	});
});

/** As on a fresh database: nobody has touched the setting. */
const neverSwitched = () => testDb.db.delete(schema.settings).run();

/** The download client has the files of the grab: import them. */
async function finishDownload(id: string) {
	await writeFiles(jobFolder('2'), release(2));
	testDb.db
		.update(schema.downloadQueue)
		.set({ status: 'completed', outputPath: jobFolder('2') })
		.where(eq(schema.downloadQueue.id, id))
		.run();
	await musicImportService.importFromQueue(id);
}

/** How many songs of the second release are in the library. */
const addedSongs = async () =>
	Object.values(await takesIn(albumFolder)).filter((take) => take === 2).length;

const SEEDING = [{ id: HASH, hash: HASH, status: 'seeding', progress: 1 } as DownloadInfo];

describe('an automatic download of an album that has its songs', () => {
	const offer = (protocol: keyof typeof candidates) => {
		offered = {
			title: RELEASE,
			guid: 'release-2',
			protocol,
			categories: [3040],
			size: 40_000_000,
			...candidates[protocol]
		};
		vi.spyOn(soulseekSearchService, 'resolveRequest').mockResolvedValue({
			username: 'peer',
			files: [],
			directory: 'Glass Harbour'
		});
	};
	const grabbed = () =>
		testDb.db
			.select({ id: schema.downloadQueue.id })
			.from(schema.downloadQueue)
			.where(eq(schema.downloadQueue.title, RELEASE))
			.get()!.id;

	/** Each way grabs a release by itself; the library has all songs when it is imported. */
	const ways = {
		'Auto-grab best on the album page': async () => {
			await importNow('1', release(1));
			await callHandler(albumSearch.POST, 'POST', undefined, {
				auth: 'admin',
				params: { id: 'album-1' }
			});
			return grabbed();
		},
		'the artist search': async () => {
			await importNow('1', release(1));
			await callHandler(
				artistSearch.POST,
				'POST',
				{ missingOnly: false },
				{ auth: 'admin', params: { id: 'artist-1' } }
			);
			return grabbed();
		},
		'a playlist import that searches': async () => {
			await importNow('1', release(1));
			testDb.db.update(schema.artists).set({ mbid: 'artist-mbid' }).run();
			testDb.db.update(schema.albums).set({ mbid: 'group-mbid' }).run();
			const artist = { mbid: 'artist-mbid', name: 'The Paper Lanterns' };
			setCachedRelease('group-mbid', {
				group: { mbid: 'group-mbid', title: 'Glass Harbour', artist, secondaryTypes: [] },
				release: { mbid: 'release-mbid', title: 'Glass Harbour', tracks: [] }
			} as unknown as Parameters<typeof setCachedRelease>[1]);
			const now = new Date().toISOString();
			const id = `job-${Math.random()}`;
			testDb.db
				.insert(schema.musicImportJobs)
				.values({
					id,
					url: 'https://open.spotify.com/playlist/abc',
					recipe: {
						scope: 'album',
						rowIds: [],
						libraryId: null,
						rootFolderId: null,
						qualityProfileId: null,
						monitored: true,
						searchAfterAdd: false
					},
					phase: 'ready',
					progress: { done: 0, total: 0 },
					result: [
						{
							mbid: 'group-mbid',
							title: 'Glass Harbour',
							artist: 'The Paper Lanterns',
							status: 'pending',
							error: null,
							artistMbid: 'artist-mbid',
							year: 2020,
							primaryType: 'Album',
							albumId: null,
							inLibrary: false,
							tracks: []
						}
					],
					createdAt: now,
					updatedAt: now
				})
				.run();
			startImportJob(id, ['group-mbid'], { searchAfterAdd: true });
			await vi.waitFor(() => expect(getPlaylistJob(id)?.phase).toBe('done'), { timeout: 10_000 });
			return grabbed();
		},
		// It searches albums without files; here they arrive while the download runs.
		'the monitoring task': async () => {
			testDb.db.update(schema.albums).set({ monitored: true, hasFile: false }).run();
			testDb.db.update(schema.artists).set({ monitored: true }).run();
			expect((await searchMissingMusic()).summary.grabbed).toBe(1);
			await writeFiles(jobFolder('1'), release(1));
			await musicImportService.importFolder('album-1', jobFolder('1'));
			return grabbed();
		}
	};
	const cases = Object.keys(ways).flatMap((way) =>
		(['usenet', 'torrent', 'soulseek'] as const).map((protocol) => ({
			way: way as keyof typeof ways,
			protocol
		}))
	);

	it.each(cases)(
		'adds the second copy while the setting is off: $way ($protocol)',
		async ({ way, protocol }) => {
			neverSwitched();
			offer(protocol);
			const id = await ways[way]();
			expect(queueRow(id)).toMatchObject({ protocol, isAutomatic: false, isUpgrade: false });
			publishImport.mockClear();

			await finishDownload(id);

			expect(await addedSongs()).toBe(3);
			expect(historyOf(RELEASE)).toEqual([{ status: 'imported', reason: null }]);
			expect(publishImport).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({ note: undefined })
			);
		}
	);

	it.each(cases)(
		'adds no second copy once it is switched on: $way ($protocol)',
		async ({ way, protocol }) => {
			offer(protocol);
			const id = await ways[way]();
			expect(queueRow(id).isAutomatic).toBe(true);

			await finishDownload(id);

			expect(await addedSongs()).toBe(0);
		}
	);
});

describe('the setting and a download that is on its way when it is switched', () => {
	beforeEach(async () => {
		await importNow('1', release(1));
	});

	it.each(['usenet', 'torrent', 'soulseek'] as const)(
		'imports it whole when it was grabbed while off (%s)',
		async (protocol) => {
			neverSwitched();
			const id = await grabRelease(protocol, true);
			setSkipsSongsAlreadyInLibrary(true);

			await finishDownload(id);

			expect(await addedSongs()).toBe(3);
		}
	);

	it.each(['usenet', 'torrent', 'soulseek'] as const)(
		'imports it whole when it was grabbed while on (%s)',
		async (protocol) => {
			const id = await grabRelease(protocol, true);
			setSkipsSongsAlreadyInLibrary(false);

			await finishDownload(id);

			expect(await addedSongs()).toBe(3);
		}
	);

	it('still gives a person the torrent that a search took while it was on', async () => {
		await finishDownload(await grabRelease('torrent', true));
		setSkipsSongsAlreadyInLibrary(false);
		inClient = SEEDING;

		await finishDownload(await grabRelease('torrent'));

		expect(await addedSongs()).toBe(3);
	});

	it('takes a picked release whole although it was on again by the import', async () => {
		const id = await grabRelease('torrent', true);
		setSkipsSongsAlreadyInLibrary(false);
		await expect(grabRelease('torrent')).rejects.toThrow('already has a download in flight');
		setSkipsSongsAlreadyInLibrary(true);

		await finishDownload(id);

		expect(await addedSongs()).toBe(3);
	});

	it.each([
		{ name: 'Retry of a download marked as a search, while off', retry: true },
		{ name: 'an import of a download marked as a search, while off', retry: false }
	])('adds everything: $name', async ({ retry }) => {
		setSkipsSongsAlreadyInLibrary(false);
		await addDownload('2', release(2), retry ? { status: 'failed', progress: '1' } : {});

		if (retry) {
			await callHandler(queueRetry.POST, 'POST', undefined, {
				auth: 'admin',
				params: { id: '2' }
			});
		} else {
			await musicImportService.importFromQueue('2');
		}

		expect(await addedSongs()).toBe(3);
	});
});

/** A debrid row has said that a search made it all along, whatever the setting is. */
describe.each([false, true])('a debrid download of a search, setting on: %s', (on) => {
	beforeEach(() => setSkipsSongsAlreadyInLibrary(on));

	it('keeps its mark when a person picks a release while it is on its way', async () => {
		await addDownload('2', {}, { protocol: 'debrid', status: 'downloading' });

		await expect(grabRelease('torrent')).rejects.toThrow('already has a download in flight');

		expect(queueRow('2').isAutomatic).toBe(true);
	});

	it('does not make a torrent that the client has one that a search took', async () => {
		await addDownload('2', {}, { protocol: 'debrid', status: 'imported', infoHash: HASH });
		inClient = SEEDING;

		await expect(grabRelease('torrent')).rejects.toThrow('Torrent already exists');
	});
});

describe('the setting in the music settings of the API', () => {
	const read = async () =>
		(await callHandler<Record<string, unknown>>(settingsRoute.GET, 'GET', undefined, {
			auth: 'user'
		})) as { status: number; data: Record<string, unknown> };
	const write = (body: unknown, auth: 'admin' | 'user' | false = 'admin') =>
		callHandler<Record<string, unknown>>(settingsRoute.PATCH, 'PATCH', body, { auth });
	const stored = () =>
		testDb.db
			.select({ key: schema.settings.key, value: schema.settings.value })
			.from(schema.settings)
			.all();

	beforeEach(neverSwitched);

	it('is off on a fresh database', async () => {
		expect(skipsSongsAlreadyInLibrary()).toBe(false);
		expect((await read()).data.skipSongsAlreadyInLibrary).toBe(false);
	});

	it('is off for any stored value but "true"', () => {
		testDb.db
			.insert(schema.settings)
			.values({ key: 'music_import_skip_songs_in_library', value: '1' })
			.run();

		expect(skipsSongsAlreadyInLibrary()).toBe(false);
	});

	it('is switched on and off by an admin', async () => {
		for (const on of [true, false]) {
			const { status, data } = await write({ skipSongsAlreadyInLibrary: on });

			expect(status).toBe(200);
			expect(data).toEqual({ success: true, skipSongsAlreadyInLibrary: on });
			expect(skipsSongsAlreadyInLibrary()).toBe(on);
			expect((await read()).data.skipSongsAlreadyInLibrary).toBe(on);
		}
	});

	it.each([
		{ auth: 'user' as const, status: 403 },
		{ auth: false as const, status: 401 }
	])('is not switched by $auth', async ({ auth, status }) => {
		expect((await write({ skipSongsAlreadyInLibrary: true }, auth)).status).toBe(status);
		expect(skipsSongsAlreadyInLibrary()).toBe(false);
	});

	it.each([
		{ body: {} },
		{ body: { skipSongsAlreadyInLibrary: 'true' } },
		{ body: { somethingElse: true } }
	])('refuses the body $body', async ({ body }) => {
		expect((await write(body)).status).toBe(400);
		expect(stored()).toEqual([]);
	});

	it('changes nothing when the profile is unknown', async () => {
		for (const body of [
			{ defaultProfileId: 'no-such-profile' },
			{ defaultProfileId: 'no-such-profile', skipSongsAlreadyInLibrary: true }
		]) {
			expect((await write(body)).status).toBe(404);
		}
		expect(stored()).toEqual([]);
	});

	it('leaves the default profile alone, and the other way round', async () => {
		const lossless = { kind: 'lossless' as const, label: 'Lossless' };
		const { id } = musicProfileService.create({ name: 'Any lossless', tiers: [lossless] });

		const first = await write({ defaultProfileId: id });
		expect(first).toMatchObject({ status: 200, data: { success: true, defaultProfileId: id } });
		expect(first.data).not.toHaveProperty('skipSongsAlreadyInLibrary');
		expect(skipsSongsAlreadyInLibrary()).toBe(false);

		await write({ skipSongsAlreadyInLibrary: true });
		expect((await read()).data.defaultProfileId).toBe(id);

		await write({ defaultProfileId: id });
		expect(skipsSongsAlreadyInLibrary()).toBe(true);
	});
});
