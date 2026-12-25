import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestDb, destroyTestDb, type TestDatabase } from '../../../test/db-helper.js';
import { taskHistory } from '#lib/server/db/schema.js';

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

const { getTaskHistoryService } = await import('./TaskHistoryService.js');

describe('runs that a restart interrupted', () => {
	afterAll(() => destroyTestDb(testDb));
	beforeEach(() => testDb.sqlite.exec('DELETE FROM task_history'));

	it('are closed at startup, and only those', async () => {
		testDb.db
			.insert(taskHistory)
			.values([
				{ id: 'cut', taskId: 'cutoffUnmet', status: 'running' },
				{ id: 'done', taskId: 'cutoffUnmet', status: 'completed' }
			])
			.run();
		const service = getTaskHistoryService();
		const current = await service.startTask('library-scan');

		await service.cleanupStaleRunning();

		const rows = Object.fromEntries(
			testDb.db
				.select()
				.from(taskHistory)
				.all()
				.map((row) => [row.id, row])
		);
		expect(rows.cut).toMatchObject({
			status: 'failed',
			errors: ['Server restarted while task was running']
		});
		expect(rows.cut.completedAt).toBeTruthy();
		expect(rows.done.status).toBe('completed');
		expect(rows[current].status).toBe('running');
		expect(service.isTaskRunning('library-scan')).toBe(true);
	});
});
