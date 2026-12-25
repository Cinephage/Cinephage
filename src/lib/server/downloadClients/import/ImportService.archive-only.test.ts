/**
 * A release packed as archives (a RAR set) has no video Cinephage can import.
 * Once the grace window is over it must fail for good, saying why, instead of
 * a retryable "no video files" that loops until "Import failed after N
 * attempts" hides the cause.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTestDb, clearTestDb, type TestDatabase } from '../../../../test/db-helper';
import { downloadClients, downloadQueue, movies, rootFolders } from '#lib/server/db/schema.js';
import { ARCHIVE_ONLY_IMPORT_ERROR } from './archive-content';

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

vi.mock('../DownloadClientManager', () => ({
	getDownloadClientManager: () => ({
		getEnabledClients: async () => [],
		getClientInstance: async () => undefined
	})
}));

const { ImportService } = await import('./ImportService');
const { invalidateFileManagementCache } = await import('#lib/server/settings/file-management.js');

const DOWNLOAD_CLIENT_ID = 'dc-archive-only';
const ROOT = '/tmp/cinephage-archive-only-root';

async function runImport(id: string) {
	const service = ImportService.getInstance();
	return (
		service as unknown as {
			_processImport: (
				id: string,
				correlationId: string
			) => Promise<{ success: boolean; error?: string; failureReason?: string }>;
		}
	)._processImport(id, 'test-correlation');
}

const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

describe('archive-only downloads', () => {
	let downloadPath: string;

	beforeEach(async () => {
		clearTestDb(testDb);
		markFailed.mockReset();
		invalidateFileManagementCache();
		downloadPath = await mkdtemp(join(tmpdir(), 'cp-archive-only-'));
		await testDb.db.insert(downloadClients).values({
			id: DOWNLOAD_CLIENT_ID,
			name: 'qbit',
			implementation: 'qbittorrent',
			enabled: true,
			host: 'localhost',
			port: 8080,
			useSsl: false
		});
		await testDb.db
			.insert(rootFolders)
			.values({ id: 'rf-archive', name: 'Movies', path: ROOT, mediaType: 'movie' })
			.onConflictDoNothing();
		ImportService.resetInstance();
	});

	afterEach(async () => {
		await rm(downloadPath, { recursive: true, force: true });
	});

	async function makeQueueItem(completedAt: string) {
		const movieId = randomUUID();
		await testDb.db.insert(movies).values({
			id: movieId,
			tmdbId: 4343,
			title: 'Archive Test',
			year: 2026,
			path: 'Archive Test (2026)',
			rootFolderId: 'rf-archive',
			hasFile: false
		});
		const id = randomUUID();
		await testDb.db.insert(downloadQueue).values({
			id,
			downloadClientId: DOWNLOAD_CLIENT_ID,
			downloadId: 'dl-archive',
			title: 'Archive.Test.2026.1080p.WEBRip-GRP',
			protocol: 'torrent',
			status: 'completed',
			outputPath: downloadPath,
			movieId,
			isAutomatic: true,
			completedAt
		});
		return id;
	}

	async function writeRarSet() {
		await writeFile(join(downloadPath, 'Archive.Test.2026.1080p.WEBRip-GRP.nfo'), 'nfo');
		await writeFile(join(downloadPath, 'Archive.Test.2026.1080p.WEBRip-GRP.part01.rar'), 'rar');
		await writeFile(join(downloadPath, 'Archive.Test.2026.1080p.WEBRip-GRP.part02.rar'), 'rar');
	}

	it('fails for good with the archive reason once the grace window has passed', async () => {
		await writeRarSet();
		const id = await makeQueueItem(minutesAgo(120));

		const result = await runImport(id);

		expect(result.success).toBe(false);
		expect(result.error).toBe(ARCHIVE_ONLY_IMPORT_ERROR);
		expect(result.failureReason).toBe('archive_only');
		expect(markFailed).toHaveBeenCalledWith(id, ARCHIVE_ONLY_IMPORT_ERROR, {
			terminalImport: true
		});
	});

	it('still waits inside the grace window, so an unpacker can extract it', async () => {
		await writeRarSet();
		const id = await makeQueueItem(minutesAgo(1));

		const result = await runImport(id);

		expect(result.error).toContain('Waiting for files');
		expect(markFailed).not.toHaveBeenCalled();
	});

	it('keeps the generic reason for a folder with neither video nor archives', async () => {
		await writeFile(join(downloadPath, 'Archive.Test.2026.1080p.WEBRip-GRP.nfo'), 'nfo');
		const id = await makeQueueItem(minutesAgo(120));

		const result = await runImport(id);

		expect(result.error).toBe('No video files found in download');
		expect(markFailed).toHaveBeenCalledWith(id, 'No video files found in download');
	});
});
