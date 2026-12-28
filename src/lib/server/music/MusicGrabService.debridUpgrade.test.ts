/**
 * A better release of an album, grabbed through a debrid provider, replaces the
 * files the album has, as it does through a torrent or usenet client.
 *
 * The search, the grab, the debrid handler, the poller, the importer and the
 * files are real, on a test database and temporary folders. The indexers and
 * the provider are stand-ins, and file links point at this machine.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as schema from '#lib/server/db/schema.js';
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

const BETTER = 'The Paper Lanterns - Glass Harbour 24BIT FLAC';
const SAME_QUALITY = 'The Paper Lanterns - Glass Harbour FLAC';
let releaseTitle = BETTER;

/** What the provider holds, by the path inside its item. */
let provided: Array<{ path: string; bytes: Buffer }> = [];

vi.mock('#lib/server/indexers/IndexerManager.js', () => ({
	getIndexerManager: async () => ({
		search: async () => ({
			releases: [
				{
					title: releaseTitle,
					guid: 'release-1',
					protocol: 'torrent',
					categories: [3040],
					magnetUrl: `magnet:?xt=urn:btih:${'a'.repeat(40)}`,
					size: 40_000_000
				}
			],
			indexerResults: [],
			searchTimeMs: 0
		})
	})
}));

const server = createServer((request, response) => {
	const { bytes } = provided[Number(request.url!.slice(1))];
	response.writeHead(200, { 'content-length': String(bytes.length) });
	response.end(bytes);
});
let port = 0;
beforeAll(async () => {
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	port = (server.address() as { port: number }).port;
});

vi.mock('#lib/server/downloadClients/DownloadClientManager.js', () => ({
	getDownloadClientManager: () => ({
		getDebridClientForAcquisition: async () => ({
			client: { id: 'client-1', name: 'Debrid', removeAfterImport: true },
			adapter: {
				provider: 'realdebrid',
				findByInfoHash: async () => null,
				submit: async () => ({ providerItemId: 'provider-1' }),
				inspect: async () => ({
					providerItemId: 'provider-1',
					readiness: 'ready',
					files: provided.map((file, index) => ({
						providerFileId: String(index),
						path: file.path,
						name: file.path.split('/').at(-1),
						sizeBytes: file.bytes.length
					}))
				}),
				resolveFreshLink: async (_item: string, id: string) => ({
					url: `http://127.0.0.1:${port}/${id}`
				}),
				delete: async () => undefined
			}
		})
	})
}));

const { musicGrabService } = await import('./MusicGrabService.js');
const { musicImportService } = await import('./MusicImportService.js');
const { searchMusicUpgrades } = await import('./MusicUpgradeSearch.js');
const { DebridPollService } =
	await import('#lib/server/downloadClients/debrid/DebridPollService.js');
const { setDefaultAcquisitionProtocol } = await import('#lib/server/settings/acquisition.js');

interface Song {
	/** What is heard; the file is told apart by it. */
	song: string;
	track?: number;
	bits?: 16 | 24;
	/** The title tag, when it is not the song's name; null for none. */
	title?: string | null;
	name?: string;
	/** The content of the file, when it is not a WAV with these tags. */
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

const TRACKS = ['Opening Bell', 'Paper Boats', 'Glass Harbour'];

let base: string;
let albumFolder: string;

beforeEach(async () => {
	written.length = 0;
	releaseTitle = BETTER;
	clearTestDb(testDb);
	testDb.db.delete(schema.blocklist).run();
	base = await mkdtemp(join(tmpdir(), 'cinephage-another-song-'));
	albumFolder = join(base, 'library', 'The Paper Lanterns', 'Glass Harbour');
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
			name: 'Debrid',
			implementation: 'realdebrid',
			host: 'localhost',
			port: 443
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
afterAll(() => {
	server.close();
	destroyTestDb(testDb);
});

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

const queueRow = () => testDb.db.select().from(schema.downloadQueue).get()!;

const stagingFolder = () => join(base, 'library', '.cinephage-debrid', queueRow().id);
const grabByHand = () =>
	musicGrabService.grabAlbum('album-1', {
		releaseGuid: 'release-1',
		acquisitionProtocol: 'debrid'
	});

/** The provider has these files ready, and the poller fetches and imports them. */
async function providerFinishes(songs: Song[], name = sceneName, folder = BETTER) {
	provided = songs.map((song) => ({
		path: `/${folder}/${song.name ?? name(song)}`,
		bytes: song.bytes ?? audio(song)
	}));
	await new DebridPollService().tickOnce();
}

const sceneName = (song: Song) =>
	`0${song.track}-${song.song.toLowerCase().replaceAll(' ', '_')}.wav`;
const libraryName = (song: Song) => `0${song.track} - ${song.song}.wav`;

const BETTER_ALBUM: Song[] = FULL_ALBUM.map((song) => ({ ...song, bits: 24 }));
const UPGRADED = {
	'01 - Opening Bell.wav': 'Opening Bell, 24 bit',
	'02 - Paper Boats.wav': 'Paper Boats, 24 bit',
	'03 - Glass Harbour.wav': 'Glass Harbour, 24 bit'
};
const BONUS: Song = { song: 'Hidden Lamp', track: 4, bits: 24 };

describe('the queue row of a debrid grab', () => {
	it('records the upgrade of the scheduled search', async () => {
		await libraryHolds(FULL_ALBUM);
		setDefaultAcquisitionProtocol('debrid');

		expect(await searchMusicUpgrades()).toMatchObject({ grabbed: 1 });

		expect(queueRow()).toMatchObject({
			protocol: 'debrid',
			isUpgrade: true,
			isAutomatic: true,
			grabReason: 'upgrade'
		});
	});

	it('records that a better release picked by hand is an upgrade', async () => {
		await libraryHolds(FULL_ALBUM);

		await grabByHand();

		expect(queueRow()).toMatchObject({
			isUpgrade: true,
			isAutomatic: false,
			grabReason: 'manual'
		});
	});

	it('records no upgrade for a release that is not better', async () => {
		await libraryHolds(FULL_ALBUM);
		const files = await heard();
		releaseTitle = SAME_QUALITY;

		await grabByHand();
		await providerFinishes(FULL_ALBUM, libraryName);

		expect(queueRow()).toMatchObject({ isUpgrade: false, status: 'imported' });
		expect(await heard()).toEqual(files);
	});
});

describe('the import of a debrid upgrade', () => {
	it.each([
		{ names: 'of its own', name: sceneName },
		{ names: 'the library has too', name: libraryName }
	])('puts the better files in place when they have names $names', async ({ name }) => {
		await libraryHolds(FULL_ALBUM);
		await grabByHand();

		await providerFinishes(BETTER_ALBUM, name);

		expect(queueRow().status).toBe('imported');
		expect(await heard()).toEqual(UPGRADED);
		await expect(readdir(stagingFolder())).rejects.toThrow('ENOENT');
	});

	// The limit of an upgrade, on every protocol: it takes the better files of the
	// album's tracks and nothing else. As a first import the same download would
	// put the bonus file in the album folder, beside two files per track.
	it('neither imports nor keeps a bonus file that is no track of the album', async () => {
		await libraryHolds(FULL_ALBUM);
		await grabByHand();

		await providerFinishes([...BETTER_ALBUM, BONUS]);

		expect(queueRow().status).toBe('imported');
		expect(await heard()).toEqual(UPGRADED);
		await expect(readdir(stagingFolder())).rejects.toThrow('ENOENT');
	});

	it('removes the staging folder after a first import, as before', async () => {
		await grabByHand();

		await providerFinishes([...BETTER_ALBUM, BONUS]);

		expect(queueRow()).toMatchObject({ isUpgrade: false, status: 'imported' });
		expect(Object.keys(await heard())).toHaveLength(4);
		await expect(readdir(stagingFolder())).rejects.toThrow('ENOENT');
	});

	it('leaves track 1 alone when the better file is the single of another song', async () => {
		await libraryHolds(FULL_ALBUM);
		const files = await heard();
		await grabByHand();

		await providerFinishes([{ song: 'Glass Harbour', track: 1, bits: 24 }]);

		expect(await heard()).toEqual(files);
		expect(queueRow()).toMatchObject({
			status: 'failed',
			errorMessage:
				'The better files of this release are other songs than the files they would replace'
		});
		// A failed import keeps what was fetched.
		expect(await readdir(stagingFolder(), { recursive: true })).toContain(
			join(BETTER, sceneName({ song: 'Glass Harbour', track: 1 }))
		);
	});

	describe('with a file that cannot be read', () => {
		const frame = Buffer.alloc(417);
		frame.writeUInt32BE(0xfffb9000);
		/** Five seconds of an MP3 without tags, 128 kbps. */
		const mp3 = Buffer.concat(Array(200).fill(frame));
		const inLibrary: Song = { song: 'Opening Bell', name: '01 - Opening Bell.mp3', bytes: mp3 };
		/** By its name it is lossless, and it is as large as a short song. */
		const damaged: Song = {
			song: 'Opening Bell',
			name: '01 - Opening Bell.flac',
			bytes: Buffer.alloc(100 * 1024, 1)
		};

		it('keeps the MP3 it would have replaced', async () => {
			await libraryHolds([inLibrary]);
			const files = await heard();
			await grabByHand();

			await providerFinishes([damaged]);

			expect(files).toEqual({ '01 - Opening Bell.mp3': 'Opening Bell, 01 - Opening Bell.mp3' });
			expect(await heard()).toEqual(files);
			expect(queueRow()).toMatchObject({
				isUpgrade: true,
				status: 'failed',
				errorMessage: 'The better files of this release could not be read'
			});
			expect(testDb.db.select().from(schema.blocklist).all()).toMatchObject([
				{ title: BETTER, albumId: 'album-1', reason: 'import_failed' }
			]);
		});

		it('replaces the other tracks of the album', async () => {
			await libraryHolds([inLibrary, ...FULL_ALBUM.slice(1)]);
			await grabByHand();

			await providerFinishes([damaged, ...BETTER_ALBUM.slice(1)]);

			expect(queueRow().status).toBe('imported');
			expect(await heard()).toEqual({
				'01 - Opening Bell.mp3': 'Opening Bell, 01 - Opening Bell.mp3',
				'02 - Paper Boats.wav': 'Paper Boats, 24 bit',
				'03 - Glass Harbour.wav': 'Glass Harbour, 24 bit'
			});
		});
	});
});
