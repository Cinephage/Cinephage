import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import {
	clearTestDb,
	createTestDb,
	destroyTestDb,
	type TestDatabase
} from '../../../../../test/db-helper';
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

const { POST } = await import('./+server.js');

const defaults = BALANCED_PROFILE.formatScores;
const [first, second] = Object.keys(defaults).filter((id) => defaults[id] !== 0);
const { [first]: _first, [second]: _second, ...stored } = defaults;

function answer(body: unknown, { id = 'balanced', role = 'admin' } = {}) {
	return POST({
		params: { id },
		locals: { user: { id: 'u1', role } },
		request: new Request('http://localhost/', { method: 'POST', body: JSON.stringify(body) })
	} as unknown as Parameters<typeof POST>[0]);
}
const row = () =>
	testDb.db.select().from(scoringProfiles).where(eq(scoringProfiles.id, 'balanced')).get();

describe('POST /api/scoring-profiles/[id]/new-scores', () => {
	afterAll(() => destroyTestDb(testDb));

	beforeEach(() => {
		clearTestDb(testDb);
		testDb.db
			.insert(scoringProfiles)
			.values({ id: 'balanced', name: 'Balanced', isBuiltIn: true, formatScores: stored })
			.run();
	});

	it('adds only the scores the admin was shown and remembers where they came from', async () => {
		const known = Object.keys(stored)[0];
		const response = await answer({ formatIds: [first, known, 'unknown'], accept: true });

		expect(await response.json()).toMatchObject({ updated: 1 });
		expect(row()).toMatchObject({
			formatScores: { ...stored, [first]: defaults[first] },
			acceptedFormatIds: [first]
		});
		expect(row()?.formatScores).not.toHaveProperty(second);
	});

	it('stores 0 for declined scores, so that they are not offered again', async () => {
		await answer({ formatIds: [first, second], accept: false });

		expect(row()?.formatScores).toEqual({ ...stored, [first]: 0, [second]: 0 });
		expect(row()?.acceptedFormatIds).toBeNull();
	});

	it('refuses users who are not admins, and profiles that are not built in', async () => {
		const body = { formatIds: [first], accept: true };
		expect((await answer(body, { role: 'user' })).status).toBe(403);
		expect((await answer(body, { id: 'nope' })).status).toBe(404);
		expect(row()?.formatScores).toEqual(stored);
	});
});
