import { afterAll, describe, expect, it, vi } from 'vitest';
import { createTestDb, destroyTestDb, type TestDatabase } from '../../../../test/db-helper.js';
import { importFailures, rejectedReleases, renamingFailures } from '#lib/server/db/schema.js';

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

const { executeHistoryCleanupTask } = await import('./HistoryCleanupTask.js');

afterAll(() => destroyTestDb(testDb));

describe('history clean-up', () => {
	it('removes refused releases and failures past the retention period', async () => {
		const at = (daysAgo: number) => new Date(Date.now() - daysAgo * 86_400_000).toISOString();
		for (const [id, when] of [
			['old', at(4000)],
			['new', at(1)]
		]) {
			testDb.db.insert(rejectedReleases).values({ id, releaseTitle: id, rejectedAt: when }).run();
			testDb.db
				.insert(importFailures)
				.values({
					id,
					releaseTitle: id,
					failureStage: 'transfer',
					reason: 'transfer_failed',
					failedAt: when
				})
				.run();
			testDb.db
				.insert(renamingFailures)
				.values({
					id,
					fileId: id,
					fileType: 'movie',
					sourcePath: 'a',
					intendedPath: 'b',
					reason: 'collision',
					failedAt: when
				})
				.run();
		}

		const result = await executeHistoryCleanupTask(null);

		for (const table of [rejectedReleases, importFailures, renamingFailures]) {
			expect(testDb.db.select({ id: table.id }).from(table).all()).toEqual([{ id: 'new' }]);
		}
		expect(result.itemsProcessed).toBe(3);
	});
});
