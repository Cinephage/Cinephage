import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestDb, destroyTestDb } from '../../../test/db-helper';
import { settings } from '#lib/server/db/schema.js';

const testDb = createTestDb();

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	}
}));

const { getSetupState, saveSetupState, startSetupAssistant } = await import('./setup-state.js');

describe('setup state', () => {
	beforeEach(() => {
		testDb.db.delete(settings).run();
	});
	afterAll(() => destroyTestDb(testDb));

	it('is done on an install older than the assistant', async () => {
		expect((await getSetupState()).status).toBe('done');
	});

	it('starts with the first account and remembers the step', async () => {
		await startSetupAssistant();
		expect(await getSetupState()).toEqual({ status: 'pending', step: 'folders' });

		await saveSetupState({ status: 'pending', step: 'metadata' });
		expect(await getSetupState()).toEqual({ status: 'pending', step: 'metadata' });
	});

	it('traps nobody behind an unreadable value', async () => {
		testDb.db.insert(settings).values({ key: 'setup_assistant', value: 'nonsense' }).run();
		expect((await getSetupState()).status).toBe('done');
	});
});
