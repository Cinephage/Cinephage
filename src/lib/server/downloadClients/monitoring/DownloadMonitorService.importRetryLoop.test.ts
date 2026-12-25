/**
 * Drives the REAL import retry loop end to end: the real pollClient hands a
 * completed download to the real ImportService, the import fails with a
 * retryable reason, the next poll revives the row because the client still
 * reports the job as completed, and the poll after that requests the import
 * again - until the attempt budget (MAX_IMPORT_ATTEMPTS) is spent.
 *
 * Only the download client and the notification publisher are fakes; the
 * database is a real in-memory one and the download folder is a real
 * temporary directory.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { createTestDb, destroyTestDb, clearTestDb } from '../../../../test/db-helper';
import {
	blocklist,
	downloadClients,
	downloadHistory,
	downloadQueue,
	episodes,
	movies,
	rootFolders,
	series
} from '#lib/server/db/schema.js';
import type { DownloadClient } from '#lib/types/downloadClient.js';
import type { DownloadInfo, IDownloadClient } from '../core/interfaces';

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

// The one download client of this test: the manager hands the same fake to
// the monitor (poll) and to the import service (path validation, move check).
let enabledClients: { client: DownloadClient; instance: IDownloadClient }[] = [];
vi.mock('../DownloadClientManager', () => ({
	getDownloadClientManager: () => ({
		getEnabledClients: async () => enabledClients,
		getClientInstance: async () => enabledClients[0]?.instance
	})
}));

const publishDownloadFailed = vi.fn();
vi.mock('#lib/server/notifications/core/app-events.js', async (importOriginal) => {
	const actual =
		await importOriginal<typeof import('#lib/server/notifications/core/app-events.js')>();
	return {
		...actual,
		publishDownloadFailed: (...args: unknown[]) => publishDownloadFailed(...args)
	};
});

const { getDownloadMonitor } = await import('./DownloadMonitorService');
const { importService } = await import('../import');

const CLIENT_ID = randomUUID();
const ROOT_FOLDER_ID = 'rf-import-retry-loop';
const NO_VIDEO_ERROR = 'No video files found in download';
// Keep in step with MAX_IMPORT_ATTEMPTS (not exported by the monitor).
const MAX_IMPORT_ATTEMPTS = 10;

let baseDir: string;
let downloadDir: string;

function makeClient(): DownloadClient {
	return {
		id: CLIENT_ID,
		name: 'sab',
		implementation: 'sabnzbd',
		enabled: true,
		host: 'localhost',
		port: 8080,
		useSsl: false,
		hasPassword: false,
		hasApiToken: false,
		removeAfterImport: false,
		allowMovies: true,
		allowTv: true,
		allowMusic: true,
		movieCategory: 'movies',
		tvCategory: 'tv',
		recentPriority: 'normal',
		olderPriority: 'normal',
		initialState: 'start',
		downloadPathLocal: baseDir,
		priority: 1
	};
}

/** The client's unchanging view: the job finished and sits in its history. */
function completedDownload(downloadId: string): DownloadInfo {
	return {
		id: downloadId,
		name: 'Test.Release.2026.1080p.WEB-GRP',
		hash: downloadId,
		progress: 1,
		status: 'completed',
		size: 1_000,
		downloadSpeed: 0,
		uploadSpeed: 0,
		savePath: downloadDir,
		contentPath: downloadDir,
		canMoveFiles: true,
		canBeRemoved: true
	};
}

async function insertCompletedRow(
	overrides: Partial<typeof downloadQueue.$inferInsert> = {}
): Promise<string> {
	const id = randomUUID();
	// Finished two hours ago: past importGraceMinutes, so an empty folder is a
	// failed attempt and not a download whose files are still arriving.
	const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60_000).toISOString();
	await testDb.db.insert(downloadQueue).values({
		id,
		downloadClientId: CLIENT_ID,
		downloadId: `nzo-${id}`,
		title: 'Test.Release.2026.1080p.WEB-GRP',
		protocol: 'usenet',
		status: 'completed',
		progress: '1',
		outputPath: downloadDir,
		clientDownloadPath: downloadDir,
		addedAt: twoHoursAgo,
		completedAt: twoHoursAgo,
		isAutomatic: true,
		...overrides
	});
	return id;
}

async function getRow(id: string) {
	const [row] = await testDb.db.select().from(downloadQueue).where(eq(downloadQueue.id, id));
	return row;
}

/**
 * markFailed() publishes the notification without awaiting it; let that
 * finish before the calls are counted.
 */
async function sentNotifications(): Promise<{ error?: string | null }[]> {
	await new Promise((resolve) => setImmediate(resolve));
	return publishDownloadFailed.mock.calls.map(([params]) => params);
}

/**
 * One poll cycle for the row, then wait until the import it may have
 * requested has run to its end. The monitor fires the import without
 * awaiting it, so the test collects the promises through spies.
 */
async function pollOnceAndSettle(queueId: string): Promise<void> {
	const requested = vi.spyOn(importService, 'requestImport');
	const processed = vi.spyOn(importService, 'processImport');
	try {
		const row = await getRow(queueId);
		const { client, instance } = enabledClients[0];
		const service = getDownloadMonitor();
		// @ts-expect-error - exercising the private poll directly
		await service.pollClient(client, instance, [row]);
		await Promise.all(requested.mock.results.map((result) => result.value));
		await Promise.all(processed.mock.results.map((result) => result.value));
	} finally {
		requested.mockRestore();
		processed.mockRestore();
	}
}

/** Poll until the import of the row has failed for good. */
async function pollUntilTerminal(queueId: string): Promise<void> {
	// Each attempt takes two polls (revive, then request the import again).
	// The bound leaves headroom and turns a loop that never ends into an error.
	const maxPolls = (MAX_IMPORT_ATTEMPTS + 2) * 3;
	for (let polls = 1; polls <= maxPolls; polls++) {
		await pollOnceAndSettle(queueId);
		const row = await getRow(queueId);
		if (row.importFailed && row.status === 'failed') return;
	}
	throw new Error(`Row did not become terminal within ${maxPolls} polls`);
}

beforeAll(async () => {
	baseDir = join(tmpdir(), `cinephage-retry-loop-${randomUUID().slice(0, 8)}`);
	downloadDir = join(baseDir, 'Test.Release.2026.1080p.WEB-GRP');
	await mkdir(downloadDir, { recursive: true });
	// A folder without any video file: the import fails with a retryable
	// reason on every attempt.
	await writeFile(join(downloadDir, 'Test.Release.2026.1080p.WEB-GRP.nfo'), 'nfo');
});

afterAll(async () => {
	destroyTestDb(testDb);
	await rm(baseDir, { recursive: true, force: true }).catch(() => {});
});

beforeEach(async () => {
	clearTestDb(testDb);
	testDb.db.delete(downloadHistory).run();
	// Nothing published by the previous test may land in this one.
	await sentNotifications();
	publishDownloadFailed.mockClear();
	await testDb.db.insert(downloadClients).values({
		id: CLIENT_ID,
		name: 'sab',
		implementation: 'sabnzbd',
		enabled: true,
		host: 'localhost',
		port: 8080,
		useSsl: false
	});
	await testDb.db
		.insert(rootFolders)
		.values({
			id: ROOT_FOLDER_ID,
			name: 'Library',
			path: join(baseDir, 'library'),
			mediaType: 'movie'
		})
		.onConflictDoNothing();
});

function useClientReporting(downloadId: string): void {
	const download = completedDownload(downloadId);
	const instance = {
		getDownloads: vi.fn().mockResolvedValue([download]),
		getDownload: vi.fn().mockResolvedValue(download)
	};
	enabledClients = [{ client: makeClient(), instance: instance as unknown as IDownloadClient }];
}

async function insertMovie(): Promise<string> {
	const movieId = randomUUID();
	await testDb.db.insert(movies).values({
		id: movieId,
		tmdbId: 4242,
		title: 'Test Movie',
		year: 2026,
		path: 'Test Movie (2026)',
		rootFolderId: ROOT_FOLDER_ID,
		hasFile: false
	});
	return movieId;
}

describe('import retry loop of one completed download', () => {
	it('counts one consecutive failure for a movie download that can never be imported', async () => {
		const movieId = await insertMovie();
		const queueId = await insertCompletedRow({ movieId });
		useClientReporting((await getRow(queueId)).downloadId);

		await pollUntilTerminal(queueId);

		// The loop really ran: every attempt of the budget was used.
		const row = await getRow(queueId);
		expect(row.importAttempts).toBe(MAX_IMPORT_ATTEMPTS);
		expect(row.status).toBe('failed');
		expect(row.importFailed).toBe(true);

		// One release that cannot be imported is one failure, not one per
		// attempt: eleven would be past the failure cap of five on its own.
		const [movie] = await testDb.db.select().from(movies).where(eq(movies.id, movieId));
		expect(movie.consecutiveFailureCount).toBe(1);
	});

	it('counts one consecutive failure for every episode of a season pack', async () => {
		const seriesId = randomUUID();
		await testDb.db.insert(series).values({
			id: seriesId,
			tmdbId: 4343,
			title: 'Test Series',
			path: 'Test Series',
			rootFolderId: ROOT_FOLDER_ID
		});
		const episodeIds = [randomUUID(), randomUUID()];
		await testDb.db.insert(episodes).values(
			episodeIds.map((id, i) => ({
				id,
				seriesId,
				seasonNumber: 1,
				episodeNumber: i + 1
			}))
		);
		const queueId = await insertCompletedRow({ seriesId, episodeIds, seasonNumber: 1 });
		useClientReporting((await getRow(queueId)).downloadId);

		await pollUntilTerminal(queueId);

		expect((await getRow(queueId)).importAttempts).toBe(MAX_IMPORT_ATTEMPTS);
		const rows = await testDb.db.select().from(episodes).where(eq(episodes.seriesId, seriesId));
		expect(rows).toHaveLength(2);
		for (const episode of rows) {
			expect(episode.consecutiveFailureCount).toBe(1);
		}
	});

	it('notifies when the download first fails and once more when it fails for good', async () => {
		const movieId = await insertMovie();
		const queueId = await insertCompletedRow({ movieId });
		useClientReporting((await getRow(queueId)).downloadId);

		await pollUntilTerminal(queueId);

		const errors = (await sentNotifications()).map((notification) => notification.error);
		expect(errors).toHaveLength(2);
		expect(errors[0]).toBe(NO_VIDEO_ERROR);
		expect(errors[1]).toMatch(/^Import failed after 11 attempts/);
	});

	it('names the reason of the last attempt in the terminal failure (#784)', async () => {
		const movieId = await insertMovie();
		const queueId = await insertCompletedRow({ movieId });
		useClientReporting((await getRow(queueId)).downloadId);

		await pollUntilTerminal(queueId);

		// "Import failed after 11 attempts" alone tells the user nothing about
		// what to fix; every attempt failed for the same, known reason.
		const terminalMessage = `Import failed after 11 attempts: ${NO_VIDEO_ERROR}`;
		expect((await getRow(queueId)).errorMessage).toBe(terminalMessage);

		const notifications = await sentNotifications();
		expect(notifications.at(-1)?.error).toBe(terminalMessage);

		// The loop guard for automatic grabs (#653) reads the same reason.
		const entries = await testDb.db.select().from(blocklist).where(eq(blocklist.movieId, movieId));
		expect(entries).toHaveLength(1);
		expect(entries[0].reason).toBe('import_failed');
		expect(entries[0].message).toContain(NO_VIDEO_ERROR);
	});
});

describe('markFailed during an import attempt', () => {
	async function insertImportingRow(importAttempts: number): Promise<{
		queueId: string;
		movieId: string;
	}> {
		const movieId = randomUUID();
		await testDb.db
			.insert(movies)
			.values({ id: movieId, tmdbId: 4444, title: 'Test Movie', path: 'Test Movie (2026)' });
		const queueId = await insertCompletedRow({ movieId, status: 'importing', importAttempts });
		return { queueId, movieId };
	}

	async function failureCount(movieId: string): Promise<number> {
		const [movie] = await testDb.db.select().from(movies).where(eq(movies.id, movieId));
		return movie.consecutiveFailureCount;
	}

	it('counts and notifies the first failed attempt, even when it is terminal', async () => {
		const { queueId, movieId } = await insertImportingRow(1);

		await getDownloadMonitor().markFailed(queueId, 'Movie not found in library', {
			terminalImport: true
		});

		expect(await failureCount(movieId)).toBe(1);
		expect(await sentNotifications()).toHaveLength(1);
	});

	it('neither counts nor notifies a later attempt that can still be retried', async () => {
		const { queueId, movieId } = await insertImportingRow(3);

		await getDownloadMonitor().markFailed(queueId, NO_VIDEO_ERROR);

		expect(await failureCount(movieId)).toBe(0);
		expect(await sentNotifications()).toHaveLength(0);
		expect((await getRow(queueId)).status).toBe('failed');
	});

	it('notifies a later attempt that ends the retries, without counting it again', async () => {
		const { queueId, movieId } = await insertImportingRow(3);

		await getDownloadMonitor().markFailed(queueId, 'Only archives in the download', {
			terminalImport: true
		});

		expect(await failureCount(movieId)).toBe(0);
		expect(await sentNotifications()).toHaveLength(1);
		expect((await getRow(queueId)).importFailed).toBe(true);
	});
});

describe('import retry loop of a download the client had lost', () => {
	/** The client answers, but neither its list nor an id lookup has the job. */
	function useClientWithoutTheJob(): void {
		const instance = {
			getDownloads: vi.fn().mockResolvedValue([]),
			getDownload: vi.fn().mockResolvedValue(null)
		};
		enabledClients = [{ client: makeClient(), instance: instance as unknown as IDownloadClient }];
	}

	/** The same outcome as for a download that was never missing. */
	async function expectOneCountedFailure(queueId: string, movieId: string): Promise<void> {
		expect((await getRow(queueId)).importAttempts).toBe(MAX_IMPORT_ATTEMPTS);

		const [movie] = await testDb.db.select().from(movies).where(eq(movies.id, movieId));
		expect(movie.consecutiveFailureCount).toBe(1);

		const errors = (await sentNotifications()).map((notification) => notification.error);
		expect(errors).toHaveLength(2);
		expect(errors[0]).toBe(NO_VIDEO_ERROR);
		expect(errors[1]).toMatch(/^Import failed after 11 attempts/);
	}

	it('counts and notifies the first failed import after one poll without the job', async () => {
		const movieId = await insertMovie();
		// Still downloading and without an output path: nothing on disk to
		// recover from. (completedAt is pre-set only so that the empty folder
		// is a failed attempt later, not a download still inside its grace.)
		const queueId = await insertCompletedRow({
			movieId,
			status: 'downloading',
			progress: '0.5',
			outputPath: null,
			clientDownloadPath: null
		});
		const { downloadId } = await getRow(queueId);

		useClientWithoutTheJob();
		await pollOnceAndSettle(queueId);
		expect((await getRow(queueId)).status).toBe('awaiting');

		// The job is back and finished. The round spent in recovery must not
		// make its first import failure look like a repeat.
		useClientReporting(downloadId);
		await pollUntilTerminal(queueId);

		await expectOneCountedFailure(queueId, movieId);
	});

	it('names the reason when the job is gone but its folder is still there (#784)', async () => {
		const movieId = await insertMovie();
		// The client has dropped the job, for example from a purged history,
		// and the folder is still on disk. Here it is handleMissingDownload()
		// that revives the row before every attempt, not updateQueueItem().
		const queueId = await insertCompletedRow({ movieId, status: 'downloading', progress: '0.9' });
		useClientWithoutTheJob();

		await pollUntilTerminal(queueId);

		await expectOneCountedFailure(queueId, movieId);
		const terminalMessage = `Import failed after 11 attempts: ${NO_VIDEO_ERROR}`;
		expect((await getRow(queueId)).errorMessage).toBe(terminalMessage);
		expect((await sentNotifications()).at(-1)?.error).toBe(terminalMessage);
		const entries = await testDb.db.select().from(blocklist).where(eq(blocklist.movieId, movieId));
		expect(entries).toHaveLength(1);
		expect(entries[0].message).toContain(NO_VIDEO_ERROR);
	});

	it('still runs every import attempt after many rounds in recovery', async () => {
		const movieId = await insertMovie();
		// What eleven backoff rounds leave on the row.
		const queueId = await insertCompletedRow({
			movieId,
			status: 'awaiting',
			importAttempts: 11,
			lastAttemptAt: new Date().toISOString()
		});
		useClientReporting((await getRow(queueId)).downloadId);

		await pollUntilTerminal(queueId);

		await expectOneCountedFailure(queueId, movieId);
	});
});
