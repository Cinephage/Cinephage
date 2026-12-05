import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { like } from 'drizzle-orm';
import { createTestDb, destroyTestDb } from '../../../test/db-helper';
import { livetvAccounts, settings } from '#lib/server/db/schema.js';

const testDb = createTestDb();

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	},
	get sqlite() {
		return testDb.sqlite;
	},
	initializeDatabase: vi.fn().mockResolvedValue(undefined)
}));

const {
	getPlexStreamLimit,
	savePlexStreamLimit,
	removePlexStreamLimit,
	getAdvertisedPlexStreamLimit,
	resolveAdvertisedPlexStreamLimit
} = await import('./stream-limits.js');

function seedAccount(id: string, playbackLimit: number | null, enabled = true): void {
	testDb.db
		.insert(livetvAccounts)
		.values({ id, name: id, providerType: 'm3u', enabled, playbackLimit })
		.run();
}

beforeEach(() => {
	testDb.db.delete(livetvAccounts).run();
	testDb.db.delete(settings).where(like(settings.key, 'livetv_hdhomerun_stream_limit:%')).run();
});

afterAll(() => destroyTestDb(testDb));

describe('resolveAdvertisedPlexStreamLimit', () => {
	it('uses the lowest provider limit Plex must respect', () => {
		expect(resolveAdvertisedPlexStreamLimit([2, 1])).toBe(1);
	});

	it('uses the default when there are no enabled accounts', () => {
		expect(resolveAdvertisedPlexStreamLimit([])).toBe(2);
	});
});

describe('saved stream limits', () => {
	it('falls back to the provider limit until an override is saved, then restores it on removal', () => {
		seedAccount('a', 6);
		seedAccount('b', 3);
		expect(getPlexStreamLimit('a', 6)).toBe(6);
		expect(getAdvertisedPlexStreamLimit()).toBe(3);

		savePlexStreamLimit('a', 1);
		expect(getPlexStreamLimit('a', 6)).toBe(1);
		expect(getAdvertisedPlexStreamLimit()).toBe(1);

		removePlexStreamLimit('a');
		expect(getPlexStreamLimit('a', 6)).toBe(6);
		expect(getAdvertisedPlexStreamLimit()).toBe(3);
	});

	it('ignores disabled accounts and limits the provider reports as zero', () => {
		seedAccount('enabled', 0);
		seedAccount('disabled', 1, false);
		expect(getPlexStreamLimit('enabled', 0)).toBe(2);
		expect(getAdvertisedPlexStreamLimit()).toBe(2);
	});
});
