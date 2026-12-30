/**
 * A download client can report a file that already lies where the import puts
 * it, for example when it saves into the library folder of the film. The import
 * then transfers the file onto itself, and the file has to be there afterwards.
 *
 * Real import on real files; the client, the monitor and the probe are stubs.
 * Every path lies below the temporary folder that each test gets for itself.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readdir, rm, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { eq } from 'drizzle-orm';
import { createTestDb, clearTestDb, type TestDatabase } from '../../../../test/db-helper';
import {
	downloadClients,
	downloadHistory,
	downloadQueue,
	movieFiles,
	movies,
	rootFolders,
	settings
} from '#lib/server/db/schema.js';
import { fileManagementSchema } from '#lib/validation/schemas.js';

const testDb: TestDatabase = createTestDb();

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	},
	get sqlite() {
		return testDb.sqlite;
	},
	initializeDatabase: vi.fn().mockResolvedValue(undefined)
}));

const markFailed = vi.fn();
vi.mock('../monitoring/DownloadMonitorService', () => ({
	downloadMonitor: {
		markImporting: vi.fn(async () => 'success'),
		markImported: vi.fn(),
		markFailed: (...args: unknown[]) => markFailed(...args)
	}
}));

// A torrent that is still seeding: its files are linked or copied, never moved.
vi.mock('../DownloadClientManager', () => ({
	getDownloadClientManager: () => ({
		getEnabledClients: async () => [],
		getClientInstance: async () => ({
			getDownload: async () => ({ status: 'seeding', canMoveFiles: false })
		})
	})
}));

const MEDIA_INFO = { videoCodec: 'hevc', width: 1920, height: 1080 };
vi.mock('#lib/server/library/media-info.js', async (importOriginal) => ({
	...(await importOriginal<typeof import('#lib/server/library/media-info.js')>()),
	mediaInfoService: { extractMediaInfo: async () => MEDIA_INFO }
}));

const { ImportService } = await import('./ImportService');
const { invalidateFileManagementCache, setFileManagementSettings } =
	await import('#lib/server/settings/file-management.js');

const MB = 1024 * 1024;
const CLIENT_ID = 'dc-onto-itself';
const TITLE = 'Example.Movie.2020.1080p.WEB-DL-GROUP';
const MOVIE_FOLDER = 'Example Movie (2020)';

describe('ImportService and a download that already lies at its destination', () => {
	let workDir: string;
	let movieFolder: string;
	let movieId: string;
	let service: ReturnType<typeof ImportService.getInstance>;

	beforeEach(async () => {
		clearTestDb(testDb);
		testDb.db.delete(downloadHistory).run();
		testDb.db.delete(settings).run();
		markFailed.mockReset();

		workDir = await mkdtemp(join(tmpdir(), 'cinephage-onto-itself-'));
		movieFolder = join(workDir, 'library', 'movies', MOVIE_FOLDER);
		await mkdir(movieFolder, { recursive: true });

		invalidateFileManagementCache();
		// No free-space floor, so the test does not depend on the disk it runs on.
		await setFileManagementSettings(
			fileManagementSchema.parse({ minimumFreeSpaceGb: 0, importMode: 'move' })
		);
		await testDb.db.insert(rootFolders).values({
			id: 'rf-film',
			name: 'rf-film',
			path: dirname(movieFolder),
			mediaType: 'movie'
		});
		await testDb.db.insert(downloadClients).values({
			id: CLIENT_ID,
			name: 'client',
			implementation: 'qbittorrent',
			enabled: true,
			host: 'localhost',
			port: 8080,
			useSsl: false
		});
		const [movie] = await testDb.db
			.insert(movies)
			.values({
				tmdbId: 7201,
				title: 'Example Movie',
				year: 2020,
				path: MOVIE_FOLDER,
				rootFolderId: 'rf-film',
				hasFile: false
			})
			.returning();
		movieId = movie.id;

		ImportService.resetInstance();
		service = ImportService.getInstance();
	});

	afterEach(async () => {
		invalidateFileManagementCache();
		await rm(workDir, { recursive: true, force: true });
	});

	/** Import what the client reports at `outputPath` for the film. */
	async function importFrom(outputPath: string) {
		const id = randomUUID();
		await testDb.db.insert(downloadQueue).values({
			id,
			downloadClientId: CLIENT_ID,
			downloadId: `job-${id}`,
			infoHash: randomUUID().replaceAll('-', ''),
			title: TITLE,
			protocol: 'torrent',
			status: 'completed',
			outputPath,
			movieId
		});
		return service.processImport(id);
	}

	/** The name the import gives the film, learnt from an ordinary import. */
	async function importOrdinaryDownload(): Promise<string> {
		const download = join(workDir, 'downloads', TITLE);
		await mkdir(download, { recursive: true });
		// A sparse file: the size counts, the content does not.
		await writeFile(join(download, `${TITLE}.mkv`), 'x');
		await truncate(join(download, `${TITLE}.mkv`), 200 * MB);

		const result = await importFrom(download);
		expect(result).toMatchObject({ success: true });
		const [name] = await readdir(movieFolder);
		return name;
	}

	it('keeps the file of a film that the client reports in the library folder', async () => {
		const name = await importOrdinaryDownload();
		// The library forgets the file: it is on disk under the name of the import,
		// and no row says that the download is already there.
		await testDb.db.delete(movieFiles).where(eq(movieFiles.movieId, movieId));

		const result = await importFrom(movieFolder);

		expect(await readdir(movieFolder)).toEqual([name]);
		const file = await lstat(join(movieFolder, name));
		expect(file.isFile()).toBe(true);
		expect(file.size).toBe(200 * MB);
		// Nothing was transferred, and the import says why.
		expect(result.success).toBe(false);
		expect(result.error).toContain('Source and destination are the same file');
	});
});
