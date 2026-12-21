/**
 * MediaBrowserManager health_issue notification: a persisted connection test
 * that starts failing notifies once; success re-arms; tests with unsaved
 * overrides and disabled servers never notify.
 */

import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { createTestDb, destroyTestDb, type TestDatabase } from '../../../../test/db-helper.js';
import { mediaBrowserServers } from '#lib/server/db/schema.js';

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

const mocks = vi.hoisted(() => ({
	test: vi.fn<() => Promise<{ success: boolean; error?: string }>>()
}));

vi.mock('./MediaBrowserClient', () => {
	class MockClient {
		test = mocks.test;
	}
	return { MediaBrowserClient: MockClient };
});

const publishHealthIssue = vi.fn();
vi.mock('#lib/server/notifications/core/app-events.js', () => ({
	publishHealthIssue: (...args: unknown[]) => publishHealthIssue(...args)
}));

const { MediaBrowserManager, resetMediaServerHealthLatch } =
	await import('./MediaBrowserManager.js');

afterAll(() => {
	destroyTestDb(testDb);
});

function seedServer(overrides: Partial<typeof mediaBrowserServers.$inferInsert> = {}): string {
	const id = randomUUID();
	testDb.db
		.insert(mediaBrowserServers)
		.values({
			id,
			name: 'Jellyfin',
			serverType: 'jellyfin',
			host: 'http://jellyfin.local',
			apiKey: 'plain-key',
			enabled: true,
			...overrides
		})
		.run();
	return id;
}

const fail = { success: false, error: 'ECONNREFUSED' };
const ok = { success: true };

describe('MediaBrowserManager health_issue notification', () => {
	const manager = new MediaBrowserManager();

	beforeEach(() => {
		testDb.db.delete(mediaBrowserServers).run();
		resetMediaServerHealthLatch();
		publishHealthIssue.mockClear();
		mocks.test.mockReset();
	});

	it('notifies once when a server starts failing, and again only after a success', async () => {
		const id = seedServer();
		mocks.test.mockResolvedValue(fail);

		await manager.testServer(id);
		await manager.testServer(id);
		expect(publishHealthIssue).toHaveBeenCalledTimes(1);
		expect(publishHealthIssue).toHaveBeenCalledWith({
			source: 'media_server',
			name: 'Jellyfin',
			message: 'ECONNREFUSED'
		});

		mocks.test.mockResolvedValueOnce(ok);
		await manager.testServer(id);
		await manager.testServer(id);
		expect(publishHealthIssue).toHaveBeenCalledTimes(2);
	});

	it('does not re-alert after a restart when the stored test had already failed', async () => {
		const id = seedServer({ testResult: 'failed', testError: 'ECONNREFUSED' });
		mocks.test.mockResolvedValue(fail);

		await manager.testServer(id);
		expect(publishHealthIssue).not.toHaveBeenCalled();
	});

	it('ignores tests run with unsaved overrides and disabled servers', async () => {
		const id = seedServer();
		const disabled = seedServer({ enabled: false });
		mocks.test.mockResolvedValue(fail);

		await manager.testServer(id, { host: 'http://other.local' });
		await manager.testServer(disabled);
		expect(publishHealthIssue).not.toHaveBeenCalled();
	});
});
