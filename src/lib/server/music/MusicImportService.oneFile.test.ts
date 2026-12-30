/**
 * A download that is one file is reported as that file. Only that file may be
 * imported: the folder around it can hold the downloads of others.
 *
 * The SABnzbd and aria2 clients, the monitor, the routes and the importer are
 * real, on a test database and real folders. Only the HTTP answers of SABnzbd
 * and aria2 are stubbed.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { access, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { eq } from 'drizzle-orm';
import { createTestDb, destroyTestDb, clearTestDb } from '../../../test/db-helper.js';
import { callHandler } from '../../../test/api-helper.js';
import { ARIA2_HASH, fakeAria2, torrentEntry } from '../../../test/aria2-fake.js';
import {
	albums,
	artists,
	blocklist,
	downloadClients,
	downloadHistory,
	downloadQueue,
	importFailures,
	mediaItems,
	rootFolders,
	settings,
	trackFiles,
	tracks
} from '#lib/server/db/schema.js';
import type { DownloadClient } from '#lib/types/downloadClient.js';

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

const { getDownloadMonitor } =
	await import('#lib/server/downloadClients/monitoring/DownloadMonitorService.js');
const { SABnzbdClient } = await import('#lib/server/downloadClients/sabnzbd/SABnzbdClient.js');
const { Aria2Client } = await import('#lib/server/downloadClients/aria2/Aria2Client.js');
const { invalidateFileManagementCache, setFileManagementSettings } =
	await import('#lib/server/settings/file-management.js');
const { fileManagementSchema } = await import('#lib/validation/schemas.js');
const { musicImportService } = await import('./MusicImportService.js');
const albumImport = await import('../../../routes/api/music/albums/[id]/import/+server.js');
const reportsRetry =
	await import('../../../routes/api/reports/import-failures/[id]/retry/+server.js');

const QUEUE_ID = 'queue-1';
const JOB = 'Example.Release';

/** One second of silence with a valid WAV header: big enough to count as audio. */
function wavBytes(bitsPerSample = 16): Buffer {
	const sampleRate = 44100;
	const dataSize = sampleRate * (bitsPerSample / 8);
	const buffer = Buffer.alloc(44 + dataSize);
	buffer.write('RIFF', 0);
	buffer.writeUInt32LE(36 + dataSize, 4);
	buffer.write('WAVE', 8);
	buffer.write('fmt ', 12);
	buffer.writeUInt32LE(16, 16);
	buffer.writeUInt16LE(1, 20);
	buffer.writeUInt16LE(1, 22);
	buffer.writeUInt32LE(sampleRate, 24);
	buffer.writeUInt32LE((sampleRate * bitsPerSample) / 8, 28);
	buffer.writeUInt16LE(bitsPerSample / 8, 32);
	buffer.writeUInt16LE(bitsPerSample, 34);
	buffer.write('data', 36);
	buffer.writeUInt32LE(dataSize, 40);
	return buffer;
}

/** The same with a RIFF INFO list that holds a title and a track number. */
function taggedWavBytes(title: string, track: number): Buffer {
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
	const buffer = Buffer.concat([wavBytes(), header, info]);
	buffer.writeUInt32LE(buffer.length - 8, 4);
	return buffer;
}

let baseDir: string;
let complete: string;
let albumFolder: string;

beforeEach(async () => {
	clearTestDb(testDb);
	for (const table of [blocklist, downloadHistory, importFailures, settings]) {
		testDb.db.delete(table).run();
	}
	invalidateFileManagementCache();
	baseDir = await mkdtemp(join(tmpdir(), 'cinephage-one-file-'));
	complete = join(baseDir, 'complete');
	albumFolder = join(baseDir, 'library', 'Example Artist', 'Example Album (2020)');
	testDb.db
		.insert(downloadClients)
		.values({
			id: 'client-1',
			name: 'Example Client',
			implementation: 'sabnzbd',
			host: 'localhost',
			port: 8080,
			downloadPathLocal: complete,
			categoryMap: { music: 'music' }
		})
		.run();
	testDb.db
		.insert(rootFolders)
		.values({ id: 'root-1', name: 'Music', path: join(baseDir, 'library'), mediaType: 'music' })
		.run();
	testDb.db.insert(mediaItems).values({ id: 'item-1', kind: 'album', title: 'Example' }).run();
	testDb.db.insert(artists).values({ id: 'artist-1', name: 'Example Artist' }).run();
	testDb.db
		.insert(albums)
		.values({
			id: 'album-1',
			mediaItemId: 'item-1',
			artistId: 'artist-1',
			title: 'Example Album',
			year: 2020,
			rootFolderId: 'root-1'
		})
		.run();
	testDb.db
		.insert(tracks)
		.values({
			id: 'track-1',
			albumId: 'album-1',
			title: 'One',
			discNumber: 1,
			trackNumber: 1,
			position: 1
		})
		.run();
});

afterEach(async () => {
	// The row says imported a little before the import has ended, and the next
	// test uses the same id: its import would be refused as already running.
	await vi.waitFor(() => expect(musicImportService.isImporting(QUEUE_ID)).toBe(false), {
		timeout: 10_000
	});
	vi.unstubAllGlobals();
	await rm(baseDir, { recursive: true, force: true });
});

afterAll(() => destroyTestDb(testDb));

async function write(path: string, content: Buffer | string = wavBytes()): Promise<string> {
	await mkdir(dirname(path), { recursive: true });
	await writeFile(path, content);
	return path;
}

/** How aria2 for Windows and the path mapping write a path. */
const slashed = (path: string) => (sep === '/' ? path : path.replaceAll(sep, '/'));

function insertRow(values: Partial<typeof downloadQueue.$inferInsert>) {
	testDb.db
		.insert(downloadQueue)
		.values({
			id: QUEUE_ID,
			downloadClientId: 'client-1',
			downloadId: 'nzo-1',
			title: JOB,
			protocol: 'usenet',
			status: 'completed',
			mediaItemId: 'item-1',
			addedAt: new Date().toISOString(),
			...values
		})
		.run();
}

const readRow = () =>
	testDb.db.select().from(downloadQueue).where(eq(downloadQueue.id, QUEUE_ID)).get()!;

const indexed = () =>
	testDb.db
		.select()
		.from(trackFiles)
		.all()
		.map((file) => [file.relativePath, file.trackId]);

/** One poll of a SABnzbd whose history holds one finished job with this `storage`. */
async function pollSabnzbd(storage: string) {
	const slot = {
		nzo_id: 'nzo-1',
		name: JOB,
		nzb_name: `${JOB}.nzb`,
		category: 'music',
		storage,
		path: join(baseDir, 'incomplete', JOB),
		bytes: wavBytes().length,
		status: 'Completed',
		fail_message: '',
		completed: 1_700_000_000,
		download_time: 10
	};
	vi.stubGlobal(
		'fetch',
		vi.fn(async (url: string) => {
			const params = new URL(url).searchParams;
			const mode = params.get('mode');
			const slots = params.get('archive') === '1' ? [] : [slot];
			const body =
				mode === 'get_config'
					? { config: { misc: { complete_dir: complete }, categories: [] } }
					: mode === 'history'
						? { history: { slots, noofslots: slots.length } }
						: { queue: { slots: [], noofslots: 0 } };
			return { ok: true, text: async () => JSON.stringify(body) };
		})
	);
	const client = testDb.db.select().from(downloadClients).get() as unknown as DownloadClient;
	const instance = new SABnzbdClient({
		host: 'localhost',
		port: 8080,
		useSsl: false,
		apiKey: 'test',
		downloadPathLocal: complete
	} as never);
	// @ts-expect-error - exercising the private poll directly
	await getDownloadMonitor().pollClient(client, instance, [readRow()]);
	await vi.waitFor(() => expect(['imported', 'failed']).toContain(readRow().status), {
		timeout: 10_000
	});
}

describe('a SABnzbd job that is one file', () => {
	it.each([
		{ storage: 'the job folder', single: false, fileName: `${JOB}.wav`, trackId: null },
		{ storage: 'the one file', single: true, fileName: `${JOB}.wav`, trackId: null },
		{ storage: 'the job folder', single: false, fileName: '01 - One.wav', trackId: 'track-1' },
		{ storage: 'the one file', single: true, fileName: '01 - One.wav', trackId: 'track-1' }
	])('is imported when storage is $storage ($fileName)', async ({ single, fileName, trackId }) => {
		const file = await write(join(complete, 'music', JOB, fileName));
		insertRow({ status: 'downloading' });

		await pollSabnzbd(single ? file : dirname(file));

		expect(readRow()).toMatchObject({ status: 'imported', errorMessage: null });
		expect(await readdir(albumFolder)).toEqual([fileName]);
		expect(indexed()).toEqual([[fileName, trackId]]);
		expect(testDb.db.select().from(albums).get()).toMatchObject({
			path: albumFolder,
			hasFile: true
		});
	});

	it('keeps the file in the download folder when the import mode is move', async () => {
		await setFileManagementSettings(fileManagementSchema.parse({ importMode: 'move' }));
		const file = await write(join(complete, 'music', JOB, `${JOB}.wav`));
		insertRow({ outputPath: file });

		await musicImportService.importFromQueue(QUEUE_ID);

		expect(readRow().status).toBe('imported');
		expect(await readFile(file)).toEqual(wavBytes());
		// A copy, not a link to the download
		expect((await stat(join(albumFolder, `${JOB}.wav`))).ino).not.toBe((await stat(file)).ino);
	});
});

describe('one file named after its download', () => {
	// SABnzbd does this. The number is part of the artist's name.
	const NAME = '2 Example Boys - Example Album';

	beforeEach(() => {
		testDb.db
			.insert(tracks)
			.values({
				id: 'track-2',
				albumId: 'album-1',
				title: 'Two',
				discNumber: 1,
				trackNumber: 2,
				position: 2
			})
			.run();
	});

	it.each([
		{ same: 'the job folder and the queue title', folder: NAME, title: NAME },
		{ same: 'only the queue title', folder: `${NAME}.1`, title: NAME },
		{ same: 'only the job folder', folder: NAME, title: 'Another.Title' }
	])('takes no track number from a name that is $same', async ({ folder, title }) => {
		const file = await write(join(complete, 'music', folder, `${NAME}.wav`));
		insertRow({ title, outputPath: file });

		await musicImportService.importFromQueue(QUEUE_ID);

		expect(indexed()).toEqual([[`${NAME}.wav`, null]]);
		expect(await readdir(albumFolder)).toEqual([`${NAME}.wav`]);
	});

	it('does not replace the track with that number in an upgrade', async () => {
		const present = await write(join(albumFolder, '02 - Two.wav'));
		await musicImportService.adoptFolder('album-1', albumFolder);
		const file = await write(join(complete, 'music', NAME, `${NAME}.wav`), wavBytes(24));
		insertRow({ title: NAME, outputPath: file, isUpgrade: true });

		await expect(musicImportService.importFromQueue(QUEUE_ID)).rejects.toThrow('not better');

		expect(await readdir(albumFolder)).toEqual(['02 - Two.wav']);
		expect(await readFile(present)).toEqual(wavBytes());
		expect(indexed()).toEqual([['02 - Two.wav', 'track-2']]);
	});

	it('keeps reading the number of a file that has a name of its own', async () => {
		const file = await write(join(complete, 'music', NAME, '02 - Unrelated.wav'));
		insertRow({ title: NAME, outputPath: file });

		await musicImportService.importFromQueue(QUEUE_ID);

		expect(indexed()).toEqual([['02 - Two.wav', 'track-2']]);
	});

	it('is still linked by its tags', async () => {
		const file = await write(
			join(complete, 'music', NAME, `${NAME}.wav`),
			taggedWavBytes('Two', 2)
		);
		insertRow({ title: NAME, outputPath: file });

		await musicImportService.importFromQueue(QUEUE_ID);

		expect(indexed()).toEqual([['02 - Two.wav', 'track-2']]);
	});
});

describe('a one-file download that is not imported', () => {
	it('changes nothing in a dry run from the album page', async () => {
		const file = await write(join(complete, 'music', JOB, `${JOB}.wav`));
		insertRow({ outputPath: file });

		const { status, data } = await callHandler(
			albumImport.POST,
			'POST',
			{ dryRun: true },
			{ auth: 'admin', params: { id: 'album-1' } }
		);

		expect(status).toBe(201);
		expect(data).toMatchObject({ filesImported: 1 });
		expect(readRow().status).toBe('completed');
		expect(indexed()).toEqual([]);
		await expect(access(albumFolder)).rejects.toThrow();
	});

	it('fails as before when the path does not exist', async () => {
		const missing = join(complete, 'music', JOB, `${JOB}.wav`);
		insertRow({ outputPath: missing });

		await expect(musicImportService.importFromQueue(QUEUE_ID)).rejects.toThrow('Not a folder');

		expect(readRow()).toMatchObject({
			status: 'failed',
			errorMessage: `Not a folder: ${missing}`
		});
	});
});

describe('one file in a folder that other downloads share', () => {
	it.each([
		{ how: 'by the queue', run: () => musicImportService.importFromQueue(QUEUE_ID) },
		{
			how: 'from the album page',
			run: async () => {
				const { status } = await callHandler(albumImport.POST, 'POST', undefined, {
					auth: 'admin',
					params: { id: 'album-1' }
				});
				expect(status).toBe(201);
			}
		}
	])('imports only that file, asked $how', async ({ run }) => {
		await setFileManagementSettings(fileManagementSchema.parse({ importMode: 'move' }));
		// A torrent client's download folder for music, as it is after other grabs
		const shared = join(complete, 'music');
		const file = await write(join(shared, '01 - One.wav'));
		const others = [
			await write(join(shared, '02 - Somebody else.wav'), wavBytes(24)),
			await write(join(shared, 'Other.Album', '01 - Other.wav'), wavBytes(24)),
			await write(join(shared, 'cover.jpg'), 'image')
		];
		insertRow({ protocol: 'torrent', outputPath: file });

		await run();

		expect(readRow().status).toBe('imported');
		expect(await readdir(albumFolder)).toEqual(['01 - One.wav']);
		expect(indexed()).toEqual([['01 - One.wav', 'track-1']]);
		for (const path of [file, ...others]) await expect(access(path)).resolves.toBeUndefined();
	});

	it('takes a file that lies directly in the download root', async () => {
		const file = await write(join(complete, '01 - One.wav'));
		await write(join(complete, '02 - Somebody else.wav'));
		insertRow({ protocol: 'torrent', outputPath: file });

		await musicImportService.importFromQueue(QUEUE_ID);

		expect(await readdir(albumFolder)).toEqual(['01 - One.wav']);
	});

	it('replaces a track with the better one file of an upgrade', async () => {
		const present = await write(join(albumFolder, '01 - One.wav'));
		await musicImportService.adoptFolder('album-1', dirname(present));
		const file = await write(join(complete, 'music', '01 - One.wav'), wavBytes(24));
		await write(join(complete, 'music', '01 - Other.wav'), wavBytes(24));
		testDb.db.update(tracks).set({ hasFile: true }).run();
		insertRow({ protocol: 'torrent', outputPath: file, isUpgrade: true });

		await musicImportService.importFromQueue(QUEUE_ID);

		expect(await readdir(albumFolder)).toEqual(['01 - One.wav']);
		expect(await readFile(present)).toEqual(wavBytes(24));
	});
});

describe('one file that is not album audio', () => {
	it.each([
		{ what: 'is not audio', name: 'notes.txt', content: wavBytes() },
		{ what: 'is too small', name: '01 - One.wav', content: Buffer.alloc(100) },
		{ what: 'is hidden', name: '.01 - One.wav', content: wavBytes() }
	])('is refused as in a folder when it $what', async ({ name, content }) => {
		const file = await write(join(complete, 'music', JOB, name), content);
		await write(join(complete, 'music', JOB + '.2', '01 - Other.wav'));

		for (const [outputPath, reported] of [
			[dirname(file), dirname(file)],
			[file, file]
		]) {
			insertRow({ outputPath });
			await expect(musicImportService.importFromQueue(QUEUE_ID)).rejects.toThrow(
				`No audio files found under ${reported}`
			);
			expect(readRow().status).toBe('failed');
			testDb.db.delete(downloadQueue).run();
		}
		expect(testDb.db.select().from(blocklist).all()).toEqual([]);
		expect(indexed()).toEqual([]);
	});
});

/**
 * One poll of an aria2 that seeds one finished torrent with these files in its
 * download folder. aria2 has no categories: the folder is the download root.
 */
async function pollAria2(name: string, mode: 'single' | 'multi', paths: string[]) {
	const length = wavBytes().length;
	const entry = torrentEntry({
		bittorrent: { info: { name }, mode },
		completedLength: String(length * paths.length),
		dir: complete,
		files: paths.map((path, index) => ({
			completedLength: String(length),
			index: String(index + 1),
			length: String(length),
			path,
			selected: 'true',
			uris: []
		})),
		totalLength: String(length * paths.length)
	});
	vi.stubGlobal('fetch', vi.fn(fakeAria2([entry]).fetch));
	testDb.db.update(downloadClients).set({ implementation: 'aria2', categoryMap: {} }).run();
	const client = testDb.db.select().from(downloadClients).get() as unknown as DownloadClient;
	const instance = new Aria2Client({ host: 'localhost', port: 6800, useSsl: false });
	// @ts-expect-error - exercising the private poll directly
	await getDownloadMonitor().pollClient(client, instance, [readRow()]);
	await vi.waitFor(() => expect(['imported', 'failed']).toContain(readRow().status), {
		timeout: 10_000
	});
}

describe('an aria2 torrent', () => {
	const grabbed = {
		protocol: 'torrent',
		status: 'downloading',
		downloadId: ARIA2_HASH,
		infoHash: ARIA2_HASH
	} as const;

	it.each([
		{ fileName: `${JOB}.wav`, trackId: null },
		{ fileName: '01 - One.wav', trackId: 'track-1' }
	])('that is one file is imported as that file ($fileName)', async ({ fileName, trackId }) => {
		const file = await write(join(complete, fileName));
		const others = [
			await write(join(complete, '02 - Somebody else.wav'), wavBytes(24)),
			await write(join(complete, 'Other.Album', '01 - Other.wav'), wavBytes(24))
		];
		insertRow(grabbed);

		await pollAria2(fileName, 'single', [slashed(file)]);

		expect(readRow()).toMatchObject({
			status: 'imported',
			errorMessage: null,
			outputPath: slashed(file)
		});
		expect(await readdir(albumFolder)).toEqual([fileName]);
		expect(indexed()).toEqual([[fileName, trackId]]);
		for (const path of [file, ...others]) await expect(access(path)).resolves.toBeUndefined();
	});

	it('with more files is imported as its folder', async () => {
		const first = await write(join(complete, JOB, '01 - One.wav'));
		const second = await write(join(complete, JOB, '02 - Two.wav'));
		await write(join(complete, 'Other.Album', '01 - Other.wav'), wavBytes(24));
		insertRow(grabbed);

		await pollAria2(JOB, 'multi', [first, second].map(slashed));

		expect(readRow()).toMatchObject({
			status: 'imported',
			outputPath: slashed(join(complete, JOB))
		});
		expect(await readdir(albumFolder)).toEqual(['01 - One.wav', '02 - Two.wav']);
	});

	it('with more files is imported as its folder when aria2 for Windows escaped the name', async () => {
		const folder = join(complete, 'Example Artist - What%3F Live%3A 2020');
		const paths = [
			await write(join(folder, '01 - One.wav')),
			await write(join(folder, '02 - Two.wav'))
		];
		insertRow(grabbed);

		await pollAria2('Example Artist - What? Live: 2020', 'multi', paths.map(slashed));

		expect(readRow()).toMatchObject({ status: 'imported', outputPath: slashed(folder) });
		expect(await readdir(albumFolder)).toEqual(['01 - One.wav', '02 - Two.wav']);
	});
});

describe('Retry import on the reports page', () => {
	it('imports the one file of a failed download', async () => {
		const file = await write(join(complete, 'music', JOB, `${JOB}.wav`));
		insertRow({ outputPath: file });
		testDb.db.update(albums).set({ rootFolderId: null }).run();
		await expect(musicImportService.importFromQueue(QUEUE_ID)).rejects.toThrow('no root folder');
		testDb.db.update(albums).set({ rootFolderId: 'root-1' }).run();
		const failure = testDb.db.select().from(importFailures).get()!;

		const { status, data } = await callHandler(reportsRetry.POST, 'POST', undefined, {
			auth: 'admin',
			params: { id: failure.id }
		});

		expect(status).toBe(200);
		expect(data).toMatchObject({ success: true, importStatus: 'imported' });
		expect(await readdir(albumFolder)).toEqual([`${JOB}.wav`]);
		expect(testDb.db.select().from(importFailures).get()?.status).toBe('resolved');
	});
});

/**
 * aria2 can have stored the first file of a torrent with more files as the path
 * of a download, on Windows with "/" behind a directory with "\\".
 */
describe('Retry import of an aria2 download stored by one of its files', () => {
	const aria2Row = {
		protocol: 'torrent',
		downloadId: ARIA2_HASH,
		infoHash: ARIA2_HASH
	} as const;

	beforeEach(() => {
		testDb.db
			.update(downloadClients)
			.set({ implementation: 'aria2', port: 6800, categoryMap: {} })
			.run();
		// aria2 no longer has the download
		vi.stubGlobal('fetch', vi.fn(fakeAria2([]).fetch));
	});

	/** A first attempt that leaves a report, then Retry on that report. */
	async function failThenRetry() {
		testDb.db.update(albums).set({ rootFolderId: null }).run();
		await expect(musicImportService.importFromQueue(QUEUE_ID)).rejects.toThrow('no root folder');
		testDb.db.update(albums).set({ rootFolderId: 'root-1' }).run();
		const failure = testDb.db.select().from(importFailures).get()!;
		return callHandler(reportsRetry.POST, 'POST', undefined, {
			auth: 'admin',
			params: { id: failure.id }
		});
	}

	it.each([
		{ stored: 'as the local path', folder: [JOB], separator: undefined },
		{ stored: 'as a Windows client path', folder: [JOB], separator: '/' },
		{ stored: 'as a Windows client path with "\\" alone', folder: [JOB], separator: '\\' },
		{ stored: 'inside a disc folder', folder: [JOB, 'CD1'], separator: undefined }
	])('is refused, stored $stored', async ({ folder, separator }) => {
		const first = await write(join(complete, ...folder, '01 - One.wav'));
		await write(join(complete, JOB, '02 - Two.wav'));
		if (separator) {
			testDb.db.update(downloadClients).set({ downloadPathRemote: 'C:\\Downloads' }).run();
			const rest = [...folder, '01 - One.wav'].join(separator);
			insertRow({ ...aria2Row, clientDownloadPath: `C:\\Downloads${separator}${rest}` });
		} else {
			insertRow({ ...aria2Row, outputPath: first });
		}

		const { status, data } = await failThenRetry();

		expect(status).toBe(500);
		// The path mapping writes "/" on every system.
		const path = separator ? slashed(first) : first;
		expect(data).toMatchObject({ success: false, error: `Not a folder: ${path}` });
		expect(readRow().status).toBe('failed');
		expect(indexed()).toEqual([]);
		expect(testDb.db.select().from(blocklist).all()).toEqual([]);
	});

	it.each([
		{ aria2: 'still has the torrent', answer: true },
		{ aria2: 'cannot be reached', answer: false }
	])('is refused when aria2 $aria2', async ({ answer }) => {
		testDb.db.update(downloadClients).set({ downloadPathLocal: null }).run();
		const first = await write(join(complete, JOB, '01 - One.wav'));
		const entry = torrentEntry({ dir: complete });
		vi.stubGlobal(
			'fetch',
			answer
				? vi.fn(fakeAria2([entry]).fetch)
				: vi.fn().mockRejectedValue(new Error('ECONNREFUSED'))
		);
		insertRow({ ...aria2Row, outputPath: first });

		const { status, data } = await failThenRetry();

		expect(status).toBe(500);
		expect(data).toMatchObject({ error: `Not a folder: ${first}` });
		expect(indexed()).toEqual([]);
	});

	it.each([
		{ where: 'in the download root', folder: [] as string[], category: undefined },
		{ where: 'in the music category folder', folder: ['music'], category: 'music' }
	])('imports a single that lies $where', async ({ folder, category }) => {
		if (category) {
			testDb.db
				.update(downloadClients)
				.set({ categoryMap: { music: category } })
				.run();
		}
		const file = await write(join(complete, ...folder, '01 - One.wav'));
		insertRow({ ...aria2Row, outputPath: file });

		const { status, data } = await failThenRetry();

		expect(status).toBe(200);
		expect(data).toMatchObject({ importStatus: 'imported' });
		expect(indexed()).toEqual([['01 - One.wav', 'track-1']]);
	});

	it('is refused when the folder of the torrent has the name of the category', async () => {
		testDb.db
			.update(downloadClients)
			.set({ categoryMap: { music: 'music' } })
			.run();
		const first = await write(join(complete, 'music', '01 - One.wav'));
		await write(join(complete, 'music', '02 - Two.wav'));
		const entry = torrentEntry({
			dir: complete,
			bittorrent: { info: { name: 'music' }, mode: 'multi' },
			files: ['01 - One.wav', '02 - Two.wav'].map((name, index) => ({
				index: String(index + 1),
				path: `${complete}/music/${name}`,
				length: '1',
				completedLength: '1',
				selected: 'true'
			}))
		});
		vi.stubGlobal('fetch', vi.fn(fakeAria2([entry]).fetch));
		insertRow({ ...aria2Row, outputPath: first });

		const { status, data } = await failThenRetry();

		expect(status).toBe(500);
		expect(data).toMatchObject({ error: `Not a folder: ${first}` });
		expect(indexed()).toEqual([]);
	});

	it.each(['/', '\\'])(
		'imports a single stored as a Windows client path with "%s"',
		async (separator) => {
			testDb.db.update(downloadClients).set({ downloadPathRemote: 'C:\\Downloads' }).run();
			await write(join(complete, '01 - One.wav'));
			insertRow({ ...aria2Row, clientDownloadPath: `C:\\Downloads${separator}01 - One.wav` });

			const { status } = await failThenRetry();

			expect(status).toBe(200);
			expect(indexed()).toEqual([['01 - One.wav', 'track-1']]);
		}
	);

	it('imports a single in the folder aria2 names for it, without a client path', async () => {
		testDb.db.update(downloadClients).set({ downloadPathLocal: null }).run();
		const file = await write(join(complete, 'own', '01 - One.wav'));
		vi.stubGlobal('fetch', vi.fn(fakeAria2([singleEntry(dirname(file), file)]).fetch));
		insertRow({ ...aria2Row, outputPath: file });

		const { status } = await failThenRetry();

		expect(status).toBe(200);
		expect(indexed()).toEqual([['01 - One.wav', 'track-1']]);
	});

	/** What aria2 answers for a torrent of one file that it saved into `dir`. */
	function singleEntry(dir: string | undefined, path: string) {
		return torrentEntry({
			bittorrent: { info: { name: '01 - One.wav' }, mode: 'single' },
			dir,
			files: [{ index: '1', path, length: '1', completedLength: '1', selected: 'true' }]
		});
	}

	it.each([
		{
			row: 'with the info hash, under a download id aria2 has forgotten',
			ids: { downloadId: '00000000000000aa', infoHash: ARIA2_HASH }
		},
		{ row: 'without an info hash', ids: { downloadId: ARIA2_HASH, infoHash: null } }
	])('imports a single in the folder aria2 names for it, for a row $row', async ({ ids }) => {
		testDb.db.update(downloadClients).set({ downloadPathLocal: null }).run();
		const file = await write(join(complete, 'own', '01 - One.wav'));
		vi.stubGlobal('fetch', vi.fn(fakeAria2([singleEntry(dirname(file), file)]).fetch));
		insertRow({ ...aria2Row, ...ids, outputPath: file });

		const { status } = await failThenRetry();

		expect(status).toBe(200);
		expect(indexed()).toEqual([['01 - One.wav', 'track-1']]);
	});

	it('imports a single in the folder aria2 names by its Windows client path', async () => {
		testDb.db.update(downloadClients).set({ downloadPathRemote: 'C:\\Downloads' }).run();
		await write(join(complete, 'own', '01 - One.wav'));
		const clientPath = 'C:\\Downloads\\own/01 - One.wav';
		const entry = singleEntry('C:\\Downloads\\own', clientPath);
		vi.stubGlobal('fetch', vi.fn(fakeAria2([entry]).fetch));
		insertRow({ ...aria2Row, clientDownloadPath: clientPath });

		const { status } = await failThenRetry();

		expect(status).toBe(200);
		expect(indexed()).toEqual([['01 - One.wav', 'track-1']]);
	});

	it('is refused by its path when aria2 names no folder for the download', async () => {
		testDb.db.update(downloadClients).set({ downloadPathLocal: null }).run();
		const file = await write(join(complete, 'own', '01 - One.wav'));
		vi.stubGlobal('fetch', vi.fn(fakeAria2([singleEntry(undefined, file)]).fetch));
		insertRow({ ...aria2Row, outputPath: file });

		const { status, data } = await failThenRetry();

		expect(status).toBe(500);
		expect(data).toMatchObject({ error: `Not a folder: ${file}` });
		expect(indexed()).toEqual([]);
	});
});
