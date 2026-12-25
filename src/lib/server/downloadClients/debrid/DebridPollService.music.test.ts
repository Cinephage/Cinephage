import { describe, it, expect, afterAll, vi } from 'vitest';
import { createServer } from 'node:http';
import { existsSync, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as schema from '#lib/server/db/schema.js';
import { createTestDb, destroyTestDb, type TestDatabase } from '../../../../test/db-helper.js';

const testDb: TestDatabase = createTestDb();
const adapter = vi.hoisted(() => ({
	inspect: vi.fn(),
	resolveFreshLink: vi.fn(),
	delete: vi.fn()
}));

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	},
	get sqlite() {
		return testDb.sqlite;
	},
	initializeDatabase: vi.fn().mockResolvedValue(undefined)
}));

vi.mock('../DownloadClientManager', async (importOriginal) => ({
	...(await importOriginal<typeof import('../DownloadClientManager')>()),
	getDownloadClientManager: () => ({
		getDebridClientForAcquisition: async () => ({
			client: { id: 'client-1', name: 'Debrid', removeAfterImport: true },
			adapter
		})
	})
}));

const { DebridPollService } = await import('./DebridPollService.js');
// Loaded on demand by the poller; loaded here so its cost is not timed as the test's
await import('#lib/server/music/MusicImportService.js');

// Big enough to count as audio rather than a stub
const BYTES = Buffer.alloc(70 * 1024);
const server = createServer((_request, response) => {
	response.writeHead(200, { 'content-length': String(BYTES.length) });
	response.end(BYTES);
});

afterAll(async () => {
	server.close();
	destroyTestDb(testDb);
});

describe('debrid album import', () => {
	it('fetches only the audio, imports it and removes the staging folder', async () => {
		await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
		const { port } = server.address() as { port: number };
		const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cine-debrid-music-'));

		testDb.db
			.insert(schema.mediaItems)
			.values({ id: 'mi', kind: 'album', title: 'Discovery', year: 2001 })
			.run();
		testDb.db.insert(schema.artists).values({ id: 'ar', name: 'Daft Punk' }).run();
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
				title: 'Discovery',
				rootFolderId: 'rf'
			})
			.run();
		testDb.db
			.insert(schema.downloadClients)
			.values({
				id: 'client-1',
				name: 'Debrid',
				implementation: 'realdebrid',
				host: 'api.real-debrid.com',
				port: 443
			})
			.run();
		testDb.db
			.insert(schema.downloadQueue)
			.values({
				id: 'q',
				downloadClientId: 'client-1',
				downloadId: 'provider-1',
				title: 'Daft Punk - Discovery FLAC',
				protocol: 'debrid',
				status: 'queued',
				mediaItemId: 'mi'
			})
			.run();

		const file = (id: string, filePath: string) => ({
			providerFileId: id,
			path: filePath,
			name: path.basename(filePath),
			sizeBytes: BYTES.length
		});
		adapter.inspect.mockResolvedValue({
			providerItemId: 'provider-1',
			readiness: 'ready',
			files: [file('1', '/Discovery/01 - One More Time.flac'), file('2', '/Discovery/cover.jpg')]
		});
		adapter.resolveFreshLink.mockResolvedValue({ url: `http://127.0.0.1:${port}/file` });

		await new DebridPollService().tickOnce();

		const row = testDb.db.select().from(schema.downloadQueue).get();
		expect(row).toMatchObject({ status: 'imported', errorMessage: null });
		expect(testDb.db.select().from(schema.trackFiles).all()).toHaveLength(1);
		expect(adapter.resolveFreshLink).toHaveBeenCalledTimes(1);
		expect(existsSync(path.join(root, '.cinephage-debrid', 'q'))).toBe(false);
		expect(adapter.delete).toHaveBeenCalledWith('provider-1');
		await fs.rm(root, { recursive: true, force: true });
	});
});
