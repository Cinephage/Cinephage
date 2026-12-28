import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestDb, type TestDatabase } from '../../../test/db-helper.js';
import { scoringProfiles } from '#lib/server/db/schema.js';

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

const { buildQualityProfiles } = await import('./qualityProfiles.js');

beforeEach(() => {
	testDb.db.delete(scoringProfiles).run();
	testDb.db
		.insert(scoringProfiles)
		.values([
			{ id: 'music', name: 'Lossless first', mediaKind: 'music' },
			{ id: 'video', name: 'Balanced', mediaKind: 'video' },
			{ id: 'old', name: 'Older', mediaKind: null }
		])
		.run();
});

describe('qualityprofile', () => {
	it.each(['Radarr', 'Sonarr'] as const)('offers %s no music profiles', async (appName) => {
		const names = (await buildQualityProfiles(appName)).map((profile) => profile.name);
		expect(names).toEqual(['Balanced', 'Older']);
	});
});
