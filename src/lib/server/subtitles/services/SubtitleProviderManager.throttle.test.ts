/**
 * When a provider is given a rest, and when it is not.
 */

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestDb, destroyTestDb, type TestDatabase } from '../../../../test/db-helper';
import { subtitleProviders } from '#lib/server/db/schema.js';
import { AuthenticationError, TooManyRequests } from '../errors/ProviderErrors';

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

const { SubtitleProviderManager } = await import('./SubtitleProviderManager');

const ID = 'provider';

describe('SubtitleProviderManager throttling', () => {
	const manager = SubtitleProviderManager.getInstance();

	beforeEach(async () => {
		vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-01-01T00:00:00Z') });
		testDb.db.delete(subtitleProviders).run();
		testDb.db
			.insert(subtitleProviders)
			.values({ id: ID, name: 'SubDL', implementation: 'subdl', enabled: true, apiKey: 'old' })
			.run();
		await manager.resetThrottle(ID);
	});

	afterEach(() => vi.useRealTimers());
	afterAll(() => destroyTestDb(testDb));

	const pass = (seconds: number) => vi.setSystemTime(Date.now() + seconds * 1000);
	const throttled = async () => manager.isThrottled((await manager.getProvider(ID))!);

	it('rests a provider that answers searches but refuses downloads', async () => {
		for (let i = 0; i < 4; i++) {
			await manager.recordError(ID, new TooManyRequests('subdl'));
			await manager.recordSuccess(ID);
			pass(10);
		}
		expect(await throttled()).toBe(false);

		await manager.recordError(ID, new TooManyRequests('subdl'));
		expect(await throttled()).toBe(true);
	});

	it('does not end the rest because of an answer that was on its way', async () => {
		for (let i = 0; i < 5; i++) await manager.recordError(ID, new TooManyRequests('subdl'));
		await manager.recordSuccess(ID);
		expect(await throttled()).toBe(true);

		pass(5 * 60 + 1);
		expect(await throttled()).toBe(false);
		await manager.recordSuccess(ID);
		expect(await manager.getProvider(ID)).toMatchObject({
			consecutiveFailures: 0,
			lastError: undefined,
			throttledUntil: undefined
		});
	});

	it('forgives errors that are far apart', async () => {
		for (let i = 0; i < 10; i++) {
			await manager.recordError(ID, new TooManyRequests('subdl'));
			pass(60);
		}
		expect(await throttled()).toBe(false);
	});

	it('starts afresh when the throttle is reset by hand', async () => {
		for (let i = 0; i < 5; i++) await manager.recordError(ID, new TooManyRequests('subdl'));
		await manager.resetThrottle(ID);
		expect(await throttled()).toBe(false);
		await manager.recordError(ID, new TooManyRequests('subdl'));
		expect(await throttled()).toBe(false);
	});

	it('tries a corrected key at once', async () => {
		await manager.recordError(ID, new AuthenticationError('subdl', 'Invalid API key'));
		await manager.updateProvider(ID, { priority: 1 });
		expect(await throttled()).toBe(true);

		await manager.updateProvider(ID, { apiKey: 'new' });
		expect(await throttled()).toBe(false);
	});

	it('keeps a quota rest when the settings change', async () => {
		for (let i = 0; i < 5; i++) await manager.recordError(ID, new TooManyRequests('subdl'));
		await manager.updateProvider(ID, { apiKey: 'new' });
		expect(await throttled()).toBe(true);
	});
});
