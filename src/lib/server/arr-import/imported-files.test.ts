import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestDb, destroyTestDb, type TestDatabase } from '../../../test/db-helper';
import { libraryJobs, monitoringSettings, rootFolders } from '#lib/server/db/schema.js';

const testDb: TestDatabase = createTestDb();

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	}
}));

const { ImportedFiles } = await import('./imported-files.js');
const { libraryJobService } = await import('#lib/server/library/jobs/LibraryJobService.js');

/** Does the next job as the worker does: matching follows a scan. */
function work() {
	const job = libraryJobService.claimNextJob()!;
	libraryJobService.markCompleted(job.id);
	if (job.type !== 'scan_root_folder') return;
	libraryJobService.enqueueJob({ type: 'match_unmatched', rootFolderId: job.rootFolderId });
}

describe('ImportedFiles', () => {
	let files: InstanceType<typeof ImportedFiles>;

	afterAll(() => destroyTestDb(testDb));

	beforeEach(() => {
		testDb.db.delete(libraryJobs).run();
		testDb.db.delete(monitoringSettings).run();
		testDb.db.delete(rootFolders).run();
		testDb.db
			.insert(rootFolders)
			.values(
				['a', 'b'].map((id) => ({ id, name: id, path: `/${id}`, mediaType: 'movie' as const }))
			)
			.run();
		files = new ImportedFiles();
	});

	it('waits from the first title until the files of every folder are matched', async () => {
		expect(await files.areWaiting()).toBe(false);
		await files.expect(['a', 'b']);
		expect(await files.areWaiting()).toBe(true);
		expect(testDb.db.select().from(libraryJobs).all()).toEqual([]);

		await files.match();
		for (let job = 0; job < 4; job++) {
			expect(await files.areWaiting()).toBe(true);
			work();
		}
		expect(await files.areWaiting()).toBe(false);

		// Another scan of that folder later on holds nothing back.
		libraryJobService.enqueueRootFolderScan('a');
		expect(await files.areWaiting()).toBe(false);
	});

	it('scans after a restart that cut the import short', async () => {
		await files.expect(['a']);

		files = new ImportedFiles();
		expect(await files.areWaiting()).toBe(true);
		work();
		work();
		expect(await files.areWaiting()).toBe(false);
	});

	it('scans again after a restart that cut the scan short', async () => {
		await files.expect(['a']);
		await files.match();
		libraryJobService.claimNextJob();

		files = new ImportedFiles();
		libraryJobService.recoverInterruptedJobs();
		expect(await files.areWaiting()).toBe(true);
		expect(libraryJobService.listActiveJobs()).toMatchObject([{ rootFolderId: 'a' }]);
	});
});
