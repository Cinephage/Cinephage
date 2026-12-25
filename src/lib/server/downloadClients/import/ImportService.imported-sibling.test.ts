/**
 * One download can be tracked by two queue rows (a failed row and the re-grab
 * that replaced it, both revived when the client reports the torrent again).
 * Once one row has imported and moved the files, the other finds an empty
 * folder. It must close as imported, not wait for files that never come.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTestDb, clearTestDb, type TestDatabase } from '../../../../test/db-helper';
import { downloadClients, downloadQueue, movies, rootFolders } from '#lib/server/db/schema.js';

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
const markImported = vi.fn();
vi.mock('../monitoring/DownloadMonitorService', () => ({
	downloadMonitor: {
		markImporting: vi.fn(async () => 'success'),
		markImported: (...args: unknown[]) => markImported(...args),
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

const DOWNLOAD_CLIENT_ID = 'dc-imported-sibling';
const ROOT = '/tmp/cinephage-imported-sibling-root';

async function seedMovie(movieId: string) {
	await testDb.db
		.insert(rootFolders)
		.values({ id: 'rf-sibling', name: 'Movies', path: ROOT, mediaType: 'movie' })
		.onConflictDoNothing();
	await testDb.db.insert(movies).values({
		id: movieId,
		tmdbId: 4242,
		title: 'Sibling Test',
		year: 2026,
		path: 'Sibling Test (2026)',
		rootFolderId: 'rf-sibling',
		hasFile: false
	});
}

async function runImport(id: string) {
	const service = ImportService.getInstance();
	return (
		service as unknown as {
			_processImport: (
				id: string,
				correlationId: string
			) => Promise<{ success: boolean; error?: string }>;
		}
	)._processImport(id, 'test-correlation');
}

describe('empty folder already imported by a sibling row', () => {
	let downloadPath: string;

	beforeEach(async () => {
		clearTestDb(testDb);
		markFailed.mockReset();
		markImported.mockReset();
		invalidateFileManagementCache();
		downloadPath = await mkdtemp(join(tmpdir(), 'cp-sibling-'));
		await testDb.db.insert(downloadClients).values({
			id: DOWNLOAD_CLIENT_ID,
			name: 'qbit',
			implementation: 'qbittorrent',
			enabled: true,
			host: 'localhost',
			port: 8080,
			useSsl: false
		});
		ImportService.resetInstance();
	});

	afterEach(async () => {
		await rm(downloadPath, { recursive: true, force: true });
	});

	const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

	async function makeRows(sibling: {
		downloadId: string;
		infoHash?: string | null;
		status: 'seeding-imported' | 'imported' | 'failed';
		downloadClientId?: string;
	}) {
		const movieId = randomUUID();
		await seedMovie(movieId);
		const staleId = randomUUID();
		const siblingId = randomUUID();
		await testDb.db.insert(downloadQueue).values([
			{
				id: siblingId,
				downloadClientId: sibling.downloadClientId ?? DOWNLOAD_CLIENT_ID,
				downloadId: sibling.downloadId,
				infoHash: sibling.infoHash ?? null,
				title: 'Sibling.Test.2026.1080p.WEB-DL.DD+.5.1-GROUP',
				protocol: 'torrent',
				status: sibling.status,
				outputPath: downloadPath,
				movieId,
				importedPath: '/library/Sibling Test (2026)/Sibling Test (2026).mkv',
				importedAt: minutesAgo(2),
				completedAt: minutesAgo(3)
			},
			{
				id: staleId,
				downloadClientId: DOWNLOAD_CLIENT_ID,
				downloadId: 'abcdef0123456789abcdef0123456789abcdef01',
				infoHash: 'abcdef0123456789abcdef0123456789abcdef01',
				title: 'Sibling Test 2026 1080p WEB-DL DD+ 5 1-GROUP',
				protocol: 'torrent',
				status: 'completed',
				outputPath: downloadPath,
				movieId,
				isAutomatic: true,
				completedAt: minutesAgo(1)
			}
		]);
		return { staleId, siblingId };
	}

	it('closes the row as imported when another row for the same hash imported it', async () => {
		const { staleId } = await makeRows({
			downloadId: 'ABCDEF0123456789ABCDEF0123456789ABCDEF01',
			status: 'seeding-imported'
		});

		const result = await runImport(staleId);

		expect(result.success).toBe(true);
		expect(markImported).toHaveBeenCalledWith(
			staleId,
			'/library/Sibling Test (2026)/Sibling Test (2026).mkv',
			'torrent'
		);
		expect(markFailed).not.toHaveBeenCalled();
	});

	it('matches the sibling by info hash too', async () => {
		const { staleId } = await makeRows({
			downloadId: 'client-specific-id',
			infoHash: 'abcdef0123456789abcdef0123456789abcdef01',
			status: 'imported'
		});

		const result = await runImport(staleId);

		expect(result.success).toBe(true);
		expect(markImported).toHaveBeenCalledWith(staleId, expect.any(String), 'torrent');
	});

	it('still waits for files when the other row for the hash has not imported', async () => {
		const { staleId } = await makeRows({
			downloadId: 'abcdef0123456789abcdef0123456789abcdef01',
			status: 'failed'
		});

		const result = await runImport(staleId);

		expect(result.success).toBe(false);
		expect(result.error).toContain('Waiting for files');
		expect(markImported).not.toHaveBeenCalled();
	});

	it('ignores an imported row of a different download client', async () => {
		await testDb.db.insert(downloadClients).values({
			id: 'dc-other',
			name: 'other',
			implementation: 'qbittorrent',
			enabled: true,
			host: 'localhost',
			port: 8081,
			useSsl: false
		});
		const { staleId } = await makeRows({
			downloadId: 'abcdef0123456789abcdef0123456789abcdef01',
			status: 'seeding-imported',
			downloadClientId: 'dc-other'
		});

		const result = await runImport(staleId);

		expect(result.error).toContain('Waiting for files');
		expect(markImported).not.toHaveBeenCalled();
	});
});
