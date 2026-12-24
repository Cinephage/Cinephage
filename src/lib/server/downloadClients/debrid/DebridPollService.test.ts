import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTestDb, destroyTestDb, type TestDatabase } from '../../../../test/db-helper';
import { unhandledRejectionsDuring } from '../../../../test/unhandled-rejections';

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

const { DebridPollService } = await import('./DebridPollService');

describe('DebridPollService', () => {
	afterEach(() => destroyTestDb(testDb));

	it('goes on polling after a failed pass, without leaving a rejection behind', async () => {
		const service = new DebridPollService();
		const tick = vi
			.spyOn(service, 'tickOnce')
			.mockRejectedValueOnce(new Error('database is locked'))
			.mockResolvedValue();
		const setTimer = vi.spyOn(globalThis, 'setTimeout');

		const unhandled = await unhandledRejectionsDuring(async () => {
			service.start();
			await vi.waitFor(() => expect(setTimer).toHaveBeenCalledWith(expect.anything(), 15_000));
		});
		await service.stop();

		expect(tick).toHaveBeenCalledTimes(1);
		expect(unhandled).toEqual([]);
	});
});
