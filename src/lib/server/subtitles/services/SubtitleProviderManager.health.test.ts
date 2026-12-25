/**
 * SubtitleProviderManager health_issue notification: a streak of failures
 * notifies once, a success re-arms, and quota errors never count.
 */

import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { createTestDb, destroyTestDb, type TestDatabase } from '../../../../test/db-helper';
import { subtitleProviders } from '#lib/server/db/schema.js';
import { DownloadLimitExceeded } from '../errors/ProviderErrors';
import { FAILURE_STREAK_THRESHOLD } from '#lib/server/notifications/core/transitions.js';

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

const publishHealthIssue = vi.fn();
vi.mock('#lib/server/notifications/core/app-events.js', () => ({
	publishHealthIssue: (...args: unknown[]) => publishHealthIssue(...args)
}));

const { SubtitleProviderManager, resetSubtitleProviderHealthLatch } =
	await import('./SubtitleProviderManager');

afterAll(() => {
	destroyTestDb(testDb);
});

function seedProvider(overrides: Partial<typeof subtitleProviders.$inferInsert> = {}): string {
	const id = randomUUID();
	testDb.db
		.insert(subtitleProviders)
		.values({ id, name: 'Podnapisi', implementation: 'podnapisi', enabled: true, ...overrides })
		.run();
	return id;
}

describe('SubtitleProviderManager health_issue notification', () => {
	const manager = SubtitleProviderManager.getInstance();

	beforeEach(() => {
		testDb.db.delete(subtitleProviders).run();
		resetSubtitleProviderHealthLatch();
		publishHealthIssue.mockClear();
	});

	it('notifies once when a failure streak reaches the threshold', async () => {
		const id = seedProvider();

		for (let i = 1; i < FAILURE_STREAK_THRESHOLD; i++) {
			await manager.recordError(id, new Error('HTTP 503'));
		}
		expect(publishHealthIssue).not.toHaveBeenCalled();

		await manager.recordError(id, new Error('HTTP 503'));
		expect(publishHealthIssue).toHaveBeenCalledTimes(1);
		expect(publishHealthIssue).toHaveBeenCalledWith({
			source: 'subtitle_provider',
			name: 'Podnapisi',
			message: 'UnknownError: HTTP 503'
		});

		await manager.recordError(id, new Error('HTTP 503'));
		expect(publishHealthIssue).toHaveBeenCalledTimes(1);
	});

	it('re-arms after a success', async () => {
		const id = seedProvider();
		for (let i = 0; i < FAILURE_STREAK_THRESHOLD; i++) await manager.recordError(id, 'timeout');
		await manager.recordSuccess(id);
		for (let i = 0; i < FAILURE_STREAK_THRESHOLD; i++) await manager.recordError(id, 'timeout');
		expect(publishHealthIssue).toHaveBeenCalledTimes(2);
	});

	it('does not re-alert after a restart when the stored streak was already over the threshold', async () => {
		const id = seedProvider({ consecutiveFailures: 10 });
		await manager.recordError(id, 'timeout');
		expect(publishHealthIssue).not.toHaveBeenCalled();
	});

	it('never alerts on quota errors', async () => {
		const id = seedProvider();
		for (let i = 0; i < FAILURE_STREAK_THRESHOLD + 2; i++) {
			await manager.recordError(id, new DownloadLimitExceeded('podnapisi'));
		}
		expect(publishHealthIssue).not.toHaveBeenCalled();
	});
});
