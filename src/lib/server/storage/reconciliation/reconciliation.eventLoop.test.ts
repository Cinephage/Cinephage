/**
 * How long a reconcile holds the event loop. The clock is a variable that the
 * work moves, and progress is counted in turns, so machine speed plays no part.
 *
 * Kept apart from reconciliation.test.ts: that file starts the service, whose
 * delayed first run would reconcile in the middle of these tests.
 */
import { describe, it, expect, afterAll, afterEach, beforeEach, vi } from 'vitest';
import { count } from 'drizzle-orm';
import {
	clearTestDb,
	createTestDb,
	destroyTestDb,
	type TestDatabase
} from '../../../../test/db-helper.js';
import { startTurnCounter } from '../../../../test/event-loop.js';
import { createMovie, createMovieFile } from '../../../../test/fixtures/index.js';
import { movieFiles, movies, storageItems } from '#lib/server/db/schema.js';
import { EVENT_LOOP_BUDGET_MS } from '#lib/server/utils/event-loop.js';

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

import {
	getReconciliationService,
	__resetReconciliationServiceForTests
} from './ReconciliationService.js';

describe('ReconciliationService and the event loop', () => {
	const COUNT = 1_200;
	let clock = 0;

	beforeEach(async () => {
		__resetReconciliationServiceForTests();
		clearTestDb(testDb);
		const ids = Array.from({ length: COUNT }, (_, i) => i + 1);
		for (let i = 0; i < COUNT; i += 200) {
			const slice = ids.slice(i, i + 200);
			await testDb.db
				.insert(movies)
				.values(slice.map((id) => createMovie({ id: `movie-${id}`, tmdbId: id })));
			await testDb.db.insert(movieFiles).values(
				slice.map(
					(id) =>
						createMovieFile({
							id: `mf-${id}`,
							movieId: `movie-${id}`
						}) as typeof movieFiles.$inferInsert
				)
			);
		}
		clock = 0;
		vi.spyOn(performance, 'now').mockImplementation(() => clock);
	});
	afterEach(() => vi.restoreAllMocks());
	afterAll(() => destroyTestDb(testDb));

	const countItems = () =>
		testDb.db.select({ count: count() }).from(storageItems).get()?.count ?? 0;

	/** Runs a reconcile and returns the most rows that changed between two turns. */
	async function mostRowsPerTurn(): Promise<number> {
		let previous = countItems();
		let most = 0;
		const sample = () => {
			const current = countItems();
			most = Math.max(most, Math.abs(current - previous));
			previous = current;
		};
		const counter = startTurnCounter(sample);
		await getReconciliationService().reconcile();
		counter.stop();
		sample();
		return most;
	}

	it('writes no more items in one go than fit into the budget', async () => {
		// The loop reads the clock once per item: every item costs 1 ms.
		vi.mocked(performance.now).mockImplementation(() => (clock += 1));

		expect(await mostRowsPerTurn()).toBeLessThanOrEqual(EVENT_LOOP_BUDGET_MS);
		const items = testDb.db.select().from(storageItems).orderBy(storageItems.tmdbId).all();
		expect(items.map((item) => item.movieFileId)).toEqual(
			Array.from({ length: COUNT }, (_, i) => `mf-${i + 1}`)
		);
	});

	it('writes one transaction per time slice', async () => {
		vi.mocked(performance.now).mockImplementation(() => (clock += 1));
		const transactions = vi.spyOn(testDb.db, 'transaction');

		await getReconciliationService().reconcile();

		// One more than full slices: the queries before the loop use up part of the first.
		expect(transactions).toHaveBeenCalledTimes(COUNT / EVENT_LOOP_BUDGET_MS + 1);
	});

	it('gives the event loop a turn between batches of stale rows', async () => {
		await getReconciliationService().reconcile();
		await testDb.db.delete(movies);
		vi.mocked(performance.now).mockImplementation(() => (clock += 100));

		expect(await mostRowsPerTurn()).toBeLessThanOrEqual(500);
		expect(countItems()).toBe(0);
	});

	it.each([
		['a full run', undefined],
		['a folder run', { type: 'folder', rootFolderId: 'rf-1' }]
	] as const)('gives the event loop a turn between the large queries of %s', async (_, scope) => {
		type Loader = () => Promise<unknown[]>;
		const service = getReconciliationService();
		const loaders = service as unknown as Record<string, Loader>;
		// Every query takes longer than the budget.
		vi.mocked(performance.now).mockImplementation(() => (clock += 100));
		const counter = startTurnCounter();
		const turnOfLoad: number[] = [];
		for (const name of [
			'loadLocalRows',
			scope ? 'loadServerItemsForTmdbIds' : 'loadServerItems',
			'loadUnmatchedServerMovieItems'
		]) {
			vi.spyOn(loaders, name).mockImplementation(async () => {
				turnOfLoad.push(counter.turns);
				return [];
			});
		}

		await service.reconcile(scope);
		counter.stop();

		expect(turnOfLoad).toEqual([0, 1, 2]);
		// Then the storage items and the links between them and the server items.
		expect(counter.turns).toBe(4);
	});
});
