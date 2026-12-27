import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	clearTestDb,
	createTestDb,
	destroyTestDb,
	type TestDatabase
} from '../../../../test/db-helper';
import { scoringProfiles } from '#lib/server/db/schema.js';
import { BALANCED_PROFILE } from '#lib/server/scoring/index.js';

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
vi.mock('#lib/server/indexers/IndexerManager.js', () => ({
	getIndexerManager: vi.fn(async () => ({ getIndexers: async () => [] }))
}));

const { load } = await import('./+page.server.js');

const defaults = BALANCED_PROFILE.formatScores;
const newId = Object.keys(defaults).find((id) => defaults[id] > 0)!;

async function newScores(formatScores: Record<string, number>) {
	testDb.db
		.insert(scoringProfiles)
		.values({ id: 'balanced', name: 'Balanced', isBuiltIn: true, formatScores })
		.run();
	const data = await load({
		url: new URL('http://localhost/settings/library/quality')
	} as unknown as Parameters<typeof load>[0]);
	return (data as { newScores: unknown[] }).newScores;
}

describe('quality settings page: scores of an app update', () => {
	afterAll(() => destroyTestDb(testDb));
	beforeEach(() => clearTestDb(testDb));

	it('offers a default score the profile does not have yet', async () => {
		const { [newId]: score, ...stored } = defaults;
		expect(await newScores(stored)).toEqual([
			{
				profileId: 'balanced',
				profileName: BALANCED_PROFILE.name,
				scores: [expect.objectContaining({ id: newId, score, isBanned: false })]
			}
		]);
	});

	it('offers nothing when every default has an answer, even 0', async () => {
		expect(await newScores({ ...defaults, [newId]: 0 })).toEqual([]);
	});
});
