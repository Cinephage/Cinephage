import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestDb, destroyTestDb } from '../../test/db-helper';

const testDb = createTestDb();
vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	}
}));

const { ensureInstallId, getInstallId, parseInstallId } = await import('./install-id.js');

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe('install ID', () => {
	beforeEach(() => {
		testDb.sqlite.prepare('DELETE FROM settings').run();
	});
	afterAll(() => destroyTestDb(testDb));

	it('mints an ID once and keeps returning the same one', async () => {
		expect(await getInstallId()).toBeNull();
		const first = await ensureInstallId();
		expect(first).toMatch(UUID_PATTERN);
		expect(await ensureInstallId()).toBe(first);
		expect(await getInstallId()).toBe(first);
	});

	it('migrates an ID from the earlier telemetry settings key', async () => {
		const legacy = '11111111-2222-4333-8444-555555555555';
		testDb.sqlite
			.prepare('INSERT INTO settings (key, value) VALUES (?, ?)')
			.run('install_count_id', legacy);
		expect(await getInstallId()).toBe(legacy);
		expect(await ensureInstallId()).toBe(legacy);
		const keys = testDb.sqlite
			.prepare(`SELECT key FROM settings`)
			.all()
			.map((row) => (row as { key: string }).key);
		expect(keys).toEqual(['installation_id']);
	});

	it('rejects malformed IDs', () => {
		expect(parseInstallId('not-a-uuid')).toBeNull();
		expect(parseInstallId('')).toBeNull();
		expect(parseInstallId(' 11111111-2222-4333-8444-555555555555 ')).toBe(
			'11111111-2222-4333-8444-555555555555'
		);
	});
});
