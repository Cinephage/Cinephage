/**
 * A dry run of the album import only reports. The route, the importer and the
 * monitor are real, on a test database and real folders.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createTestDb, destroyTestDb, clearTestDb } from '../../../../../../test/db-helper';
import { callHandler } from '../../../../../../test/api-helper';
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
	trackFiles,
	tracks
} from '#lib/server/db/schema.js';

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

const published = vi.hoisted(() => ({ publishDownloadFailed: vi.fn(), publishImport: vi.fn() }));
vi.mock('#lib/server/notifications/core/app-events.js', async (importOriginal) => ({
	...(await importOriginal<object>()),
	...published
}));

const { POST } = await import('./+server');
const { downloadMonitor } = await import('#lib/server/downloadClients/monitoring/index.js');

/** One second of silence with a valid WAV header: big enough to count as audio. */
function wavBytes(): Buffer {
	const buffer = Buffer.alloc(44 + 88200);
	buffer.write('RIFF', 0);
	buffer.writeUInt32LE(36 + 88200, 4);
	buffer.write('WAVE', 8);
	buffer.write('fmt ', 12);
	buffer.writeUInt32LE(16, 16);
	buffer.writeUInt16LE(1, 20);
	buffer.writeUInt16LE(1, 22);
	buffer.writeUInt32LE(44100, 24);
	buffer.writeUInt32LE(88200, 28);
	buffer.writeUInt16LE(2, 32);
	buffer.writeUInt16LE(16, 34);
	buffer.write('data', 36);
	buffer.writeUInt32LE(88200, 40);
	return buffer;
}

let baseDir: string;
let job: string;
const events = vi.fn();

beforeEach(async () => {
	clearTestDb(testDb);
	for (const table of [downloadHistory, blocklist, importFailures]) testDb.db.delete(table).run();
	vi.clearAllMocks();
	downloadMonitor.on('queue:failed', events);
	baseDir = await fs.mkdtemp(join(tmpdir(), 'cinephage-dry-run-'));
	job = join(baseDir, 'complete', 'Example.Release');
	testDb.db
		.insert(downloadClients)
		.values({ id: 'client-1', name: 'sab', implementation: 'sabnzbd', host: 'h', port: 1 })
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
	testDb.db
		.insert(downloadQueue)
		.values({
			id: 'queue-1',
			downloadClientId: 'client-1',
			downloadId: 'nzo-1',
			title: 'Example.Release',
			protocol: 'usenet',
			status: 'completed',
			outputPath: job,
			mediaItemId: 'item-1'
		})
		.run();
});

afterEach(async () => {
	downloadMonitor.off('queue:failed', events);
	vi.restoreAllMocks();
	await fs.rm(baseDir, { recursive: true, force: true });
});
afterAll(() => destroyTestDb(testDb));

async function write(name: string, content: Buffer | string) {
	await fs.mkdir(dirname(join(job, name)), { recursive: true });
	await fs.writeFile(join(job, name), content);
}

/** Every row and file a failed or successful import could touch. */
async function state() {
	const tables = [
		downloadQueue,
		downloadHistory,
		blocklist,
		importFailures,
		trackFiles,
		albums,
		tracks,
		mediaItems
	];
	return {
		rows: tables.map((table) => testDb.db.select().from(table).all()),
		files: (await fs.readdir(baseDir, { recursive: true })).sort()
	};
}

const run = (body: Record<string, unknown> = { dryRun: true }) =>
	callHandler(POST, 'POST', body, { auth: 'admin', params: { id: 'album-1' } });

/** The folder cannot be read: not one of the application's own errors. */
function breakReading() {
	const error = Object.assign(new Error('EIO: i/o error, scandir'), { code: 'EIO' });
	vi.spyOn(fs, 'readdir').mockRejectedValueOnce(error);
}

const failures = [
	{ what: 'there is no audio', status: 400, arrange: async () => write('readme.txt', 'x') },
	{
		what: 'the folder is gone',
		status: 400,
		arrange: async () => {}
	},
	{
		what: 'the folder cannot be read',
		status: 500,
		arrange: async () => {
			await write('01 - One.wav', wavBytes());
		}
	}
];

describe('a dry run of the album import', () => {
	it.each(failures)('changes nothing when $what', async ({ status, arrange }) => {
		await arrange();
		const before = await state();
		// Set up after the snapshot, which reads folders too
		if (status === 500) breakReading();

		const response = await run();

		expect(response.status).toBe(status);
		expect(await state()).toEqual(before);
		expect(events).not.toHaveBeenCalled();
		expect(published.publishDownloadFailed).not.toHaveBeenCalled();
	});

	it('changes nothing when the import would work', async () => {
		await write('01 - One.wav', wavBytes());
		// An earlier failure of this download stays open
		testDb.db
			.insert(importFailures)
			.values({
				releaseTitle: 'Example.Release',
				downloadClientId: 'client-1',
				sourcePath: job,
				failureStage: 'unknown',
				reason: 'unknown',
				reasonDetail: 'x',
				failedAt: new Date().toISOString(),
				status: 'failed'
			})
			.run();
		const before = await state();

		const response = await run();

		expect(response.status).toBe(201);
		expect(response.data).toMatchObject({ filesImported: 1, tracksMatched: 1 });
		expect(await state()).toEqual(before);
		expect(published.publishImport).not.toHaveBeenCalled();
	});

	it('changes nothing for a folder given by path', async () => {
		await write('readme.txt', 'x');
		const before = await state();

		const response = await run({ path: job, dryRun: true });

		expect(response.status).toBe(400);
		expect(await state()).toEqual(before);
	});
});

describe('a real import that fails', () => {
	it.each(failures)('is recorded when $what', async ({ status, arrange }) => {
		await arrange();
		if (status === 500) breakReading();

		const response = await run({});

		expect(response.status).toBe(status);
		expect(testDb.db.select().from(downloadQueue).get()).toMatchObject({
			status: 'failed',
			importFailed: true
		});
		expect(testDb.db.select().from(downloadHistory).all()).toHaveLength(1);
		expect(testDb.db.select().from(importFailures).all()).toHaveLength(1);
		// Only an error that is not the application's own blocks the release
		expect(testDb.db.select().from(blocklist).all()).toHaveLength(status === 500 ? 1 : 0);
		expect(events).toHaveBeenCalledTimes(1);
		expect(published.publishDownloadFailed).toHaveBeenCalledTimes(1);
	});
});
