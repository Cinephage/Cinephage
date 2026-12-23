import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestDb, destroyTestDb, type TestDatabase } from '../../../../test/db-helper.js';
import { importFailures } from '#lib/server/db/schema.js';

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

const { recordImportFailure, resolveImportFailures } = await import('./import-failures.js');

const release = { releaseTitle: 'Film.2026', downloadClientId: 'qbit' };
const noFiles = {
	failureStage: 'path_resolution' as const,
	reason: 'path_unavailable' as const,
	reasonDetail: 'No video files found in download'
};
const rows = () => testDb.db.select().from(importFailures).all();

afterAll(() => destroyTestDb(testDb));
beforeEach(() => testDb.db.delete(importFailures).run());

describe('import failures', () => {
	it('counts the same failure of a release up instead of adding a row per try', async () => {
		await recordImportFailure({ ...release, ...noFiles, sourcePath: '/downloads/film' });
		await recordImportFailure({ ...release, ...noFiles });
		await recordImportFailure({ ...release, ...noFiles, reasonDetail: 'Still nothing' });

		expect(rows()).toHaveLength(1);
		expect(rows()[0]).toMatchObject({
			attemptCount: 3,
			sourcePath: '/downloads/film',
			reasonDetail: 'Still nothing',
			status: 'failed'
		});
	});

	it('keeps other problems, releases and clients apart', async () => {
		await recordImportFailure({ ...release, ...noFiles });
		await recordImportFailure({
			...release,
			failureStage: 'max_retries',
			reason: 'max_retries_exceeded'
		});
		await recordImportFailure({ ...noFiles, releaseTitle: 'Other' });
		await recordImportFailure({ ...noFiles, ...release, downloadClientId: 'sab' });

		expect(rows()).toHaveLength(4);
	});

	it('closes what a release had failed on once it is imported', async () => {
		await recordImportFailure({ ...release, ...noFiles });
		await recordImportFailure({ ...noFiles, releaseTitle: 'Other' });

		await resolveImportFailures(release);
		expect(rows().map((row) => [row.releaseTitle, row.status])).toEqual([
			['Film.2026', 'resolved'],
			['Other', 'failed']
		]);
		expect(rows()[0].resolvedAt).toBeTruthy();

		// The same release fails again later: that is a new problem.
		await recordImportFailure({ ...release, ...noFiles });
		expect(rows()).toHaveLength(3);
	});
});
