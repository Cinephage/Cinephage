import { mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { createTestDb, destroyTestDb, type TestDatabase } from '../../../test/db-helper';
import { libraryJobs, monitoringSettings, rootFolders } from '#lib/server/db/schema.js';

const testDb: TestDatabase = createTestDb();

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	},
	get sqlite() {
		return testDb.sqlite;
	}
}));

const { ImportedFiles } = await import('./imported-files.js');
const { libraryJobService } = await import('#lib/server/library/jobs/LibraryJobService.js');
const { LibraryJobWorker } = await import('#lib/server/library/jobs/LibraryJobWorker.js');
const { diskScanService } = await import('#lib/server/library/disk-scan.js');

describe('ImportedFiles with the real worker and scan', () => {
	let files: InstanceType<typeof ImportedFiles>;
	let worker: InstanceType<typeof LibraryJobWorker>;
	let root: string;

	afterAll(() => destroyTestDb(testDb));

	beforeEach(async () => {
		testDb.db.delete(libraryJobs).run();
		testDb.db.delete(monitoringSettings).run();
		testDb.db.delete(rootFolders).run();
		root = await mkdtemp(join(tmpdir(), 'cinephage-imported-'));
		for (const id of ['a', 'b']) {
			await mkdir(join(root, id));
			testDb.db
				.insert(rootFolders)
				.values({ id, name: id, path: join(root, id), mediaType: 'movie' })
				.run();
		}
		files = new ImportedFiles();
		worker = new LibraryJobWorker();
	});

	afterEach(() => rm(root, { recursive: true, force: true }));

	const work = async () => {
		while (await worker.processOne());
	};
	const failures = () =>
		libraryJobService.listJobs({ status: 'failed' }).map(({ errorMessage }) => errorMessage);

	/** What the periodic scan, the folder watcher and the scan at start do: no job. */
	const workDuringAnotherScan = async () => {
		const other = diskScanService.scanRootFolder('b');
		await work();
		await other;
		expect(failures()).toEqual(['A scan is already in progress']);
	};

	it('waits through the scan and the matching', async () => {
		await files.expect(['a']);
		await files.match();
		expect(await files.areWaiting()).toBe(true);
		await worker.processOne();
		expect(libraryJobService.listActiveJobs()).toMatchObject([{ type: 'match_unmatched' }]);
		expect(await files.areWaiting()).toBe(true);
		await worker.processOne();
		expect(await files.areWaiting()).toBe(false);
	});

	it('scans again when another scan was running', async () => {
		await files.expect(['a']);
		await files.match();
		await workDuringAnotherScan();

		expect(await files.areWaiting()).toBe(true);
		await work();
		expect(await files.areWaiting()).toBe(false);
	});

	it('scans again when another scan was running after a restart', async () => {
		await files.expect(['a']);
		files = new ImportedFiles();
		expect(await files.areWaiting()).toBe(true);
		await workDuringAnotherScan();

		files = new ImportedFiles();
		expect(await files.areWaiting()).toBe(true);
		await work();
		expect(await files.areWaiting()).toBe(false);
	});

	it('scans only the folder again whose scan failed', async () => {
		await rename(join(root, 'b'), join(root, 'away'));
		await files.expect(['a', 'b']);
		await files.match();
		await work();

		expect(await files.areWaiting()).toBe(true);
		expect(libraryJobService.listActiveJobs()).toMatchObject([{ rootFolderId: 'b' }]);
	});

	it('waits as long as the folder cannot be read', async () => {
		await rename(join(root, 'a'), join(root, 'away'));
		await files.expect(['a']);
		await files.match();
		for (let time = 0; time < 3; time++) {
			await work();
			expect(await files.areWaiting()).toBe(true);
		}

		await rename(join(root, 'away'), join(root, 'a'));
		await work();
		expect(await files.areWaiting()).toBe(false);
	});

	it('tells which folder the searches wait for, and why, without acting on it', async () => {
		await rename(join(root, 'b'), join(root, 'away'));
		await files.expect(['a', 'b']);
		expect(await files.status()).toMatchObject({
			folders: [
				{ id: 'a', failed: false },
				{ id: 'b', failed: false }
			]
		});
		await files.match();
		expect(await files.status()).toMatchObject({
			folders: [
				{ id: 'a', failed: false },
				{ id: 'b', failed: false }
			]
		});
		await work();

		const [error] = failures();
		expect(error).toBeTruthy();
		const wait = {
			folders: [{ id: 'b', name: 'b', path: join(root, 'b'), failed: true, error }]
		};
		expect(await files.status()).toEqual(wait);
		expect(await files.status()).toEqual(wait);
		expect(libraryJobService.listActiveJobs()).toEqual([]);

		await rename(join(root, 'away'), join(root, 'b'));
		expect(await files.areWaiting()).toBe(true);
		expect(await files.status()).toMatchObject({ folders: [{ id: 'b', failed: false }] });
		await work();
		expect(await files.status()).toBeNull();
		expect(testDb.db.select().from(monitoringSettings).all()).toHaveLength(1);
		expect(await files.areWaiting()).toBe(false);
		expect(await files.status()).toBeNull();
	});

	it('still tells about the wait after a restart, until the folder is removed', async () => {
		await files.expect(['a']);
		await files.match();
		await work();
		files = new ImportedFiles();
		expect(await files.status()).toMatchObject({ folders: [{ id: 'a', failed: false }] });
		expect(libraryJobService.listActiveJobs()).toEqual([]);

		testDb.db.delete(rootFolders).where(eq(rootFolders.id, 'a')).run();
		expect(await files.status()).toBeNull();
	});

	it('takes a scan that someone else asked for', async () => {
		await files.expect(['a']);
		await files.match();
		await workDuringAnotherScan();
		await new Promise((resolve) => setTimeout(resolve, 2));

		libraryJobService.enqueueRootFolderScan('a');
		await work();
		expect(await files.areWaiting()).toBe(false);
	});

	it('scans again when the matching was cancelled before it started', async () => {
		await files.expect(['a']);
		await files.match();
		await worker.processOne();
		libraryJobService.cancelJob(libraryJobService.listActiveJobs()[0].id);

		expect(await files.areWaiting()).toBe(true);
		expect(libraryJobService.listActiveJobs()).toMatchObject([{ type: 'scan_root_folder' }]);
	});

	it('does not wait for a folder that was removed', async () => {
		await files.expect(['a']);
		await files.match();
		testDb.db.delete(rootFolders).where(eq(rootFolders.id, 'a')).run();
		expect(await files.areWaiting()).toBe(false);
	});

	it('does not trust an older completed match for a new scan', async () => {
		await files.expect(['a']);
		const earlier = libraryJobService.enqueueJob({ type: 'match_unmatched', rootFolderId: 'a' });
		libraryJobService.markCompleted(earlier.id);
		await new Promise((resolve) => setTimeout(resolve, 2));
		await files.match();
		const scan = libraryJobService.listActiveJobs()[0];
		libraryJobService.markCompleted(scan.id);

		expect(await files.areWaiting()).toBe(true);
		await work();
		expect(await files.areWaiting()).toBe(false);
	});

	it('does not wait for a folder that was removed after a restart', async () => {
		await files.expect(['a', 'b']);
		files = new ImportedFiles();
		testDb.db.delete(rootFolders).where(eq(rootFolders.id, 'a')).run();

		expect(await files.areWaiting()).toBe(true);
		await work();
		expect(await files.areWaiting()).toBe(false);

		await files.expect(['b']);
		files = new ImportedFiles();
		testDb.db.delete(rootFolders).run();
		expect(await files.areWaiting()).toBe(false);
	});
});
