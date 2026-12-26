import { describe, it, expect, afterAll, afterEach, beforeEach, vi } from 'vitest';
import {
	createTestDb,
	destroyTestDb,
	clearTestDb,
	type TestDatabase
} from '../../../../test/db-helper.js';
import { startTurnCounter } from '../../../../test/event-loop.js';
import { libraries, storageInsights } from '#lib/server/db/schema.js';
import type { StorageInsightRule } from './types.js';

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

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	},
	get sqlite() {
		return testDb.sqlite;
	},
	initializeDatabase: vi.fn().mockResolvedValue(undefined)
}));

const reconciliation = await vi.hoisted(async () => {
	const { EventEmitter } = await import('node:events');
	return new EventEmitter();
});
vi.mock('#lib/server/storage/reconciliation/ReconciliationService.js', () => ({
	getReconciliationService: () => reconciliation
}));

import { getInsightsService, __resetInsightsServiceForTests } from './InsightsService.js';

describe('InsightsService', () => {
	afterAll(() => {
		destroyTestDb(testDb);
	});

	beforeEach(async () => {
		__resetInsightsServiceForTests();
		// clearTestDb does not wipe libraries/rootFolders; migrations seed system
		// libraries (with no root folder) which HealthIssuesRule would flag. Clear
		// them so the DB is genuinely empty for a zero-findings baseline.
		testDb.db.delete(libraries).run();
		await clearTestDb(testDb);
	});

	it('has correct BackgroundService metadata', () => {
		const service = getInsightsService();
		expect(service.name).toBe('InsightsService');
		expect(typeof service.start).toBe('function');
		expect(typeof service.stop).toBe('function');
		expect(['pending', 'starting', 'ready', 'error']).toContain(service.status);
	});

	it('runAllRules returns skipped=true when lock is held', async () => {
		const service = getInsightsService();
		// Manually hold the lock by triggering two concurrent runs
		const first = service.runAllRules();
		const second = await service.runAllRules();
		await first;
		expect(second.skipped).toBe(true);
	});

	it('produces zero findings on an empty library', async () => {
		const service = getInsightsService();
		const result = await service.runAllRules();
		expect(result.skipped).toBe(false);
		expect(result.findingsCount).toBe(0);
		expect(await testDb.db.select().from(storageInsights)).toHaveLength(0);
	});

	describe('event loop', () => {
		let clock = 0;

		beforeEach(() => {
			clock = 0;
			vi.spyOn(performance, 'now').mockImplementation(() => clock);
		});
		afterEach(() => vi.restoreAllMocks());

		/** Runs rules of the given cost in ms; returns the turns taken before each. */
		async function turnsBeforeRules(costs: number[], failing: number[] = []): Promise<number[]> {
			const counter = startTurnCounter();
			const turnOfRule: number[] = [];
			const service = getInsightsService();
			Object.assign(service, {
				rules: costs.map((cost, i): StorageInsightRule => ({
					type: 'health-issues',
					evaluate: async () => {
						turnOfRule.push(counter.turns);
						clock += cost;
						if (failing.includes(i)) throw new Error('rule failed');
						return [];
					}
				}))
			});
			await service.runAllRules();
			counter.stop();
			return turnOfRule.map((turn) => turn - turnOfRule[0]);
		}

		it('gets a turn after a rule that used up the budget, and only then', async () => {
			expect(await turnsBeforeRules([50, 1, 50, 50])).toEqual([0, 1, 1, 2]);
		});

		it('gets a turn when several short rules add up to the budget', async () => {
			expect(await turnsBeforeRules([3, 3, 3, 3, 3])).toEqual([0, 0, 1, 1, 2]);
		});

		it('gets a turn after a rule that failed', async () => {
			expect(await turnsBeforeRules([50, 1], [0])).toEqual([0, 1]);
		});
	});

	describe('a reconcile that finishes during a run', () => {
		const turns = async (count: number) => {
			for (let i = 0; i < count; i++) await new Promise((resolve) => setImmediate(resolve));
		};
		const settle = () => turns(10);

		/** A library with one number in it, and a rule that waits after reading it. */
		async function startService() {
			const state = { library: 1, runs: 0, reachedEnd: Promise.withResolvers<void>() };
			const rule: StorageInsightRule = {
				type: 'health-issues',
				evaluate: async () => {
					state.runs++;
					const itemCount = state.library;
					await state.reachedEnd.promise;
					return [
						{
							type: 'health-issues',
							severity: 'info',
							scope: 'global',
							title: 'Count',
							summary: 'Count',
							itemCount
						}
					];
				}
			};
			const service = getInsightsService();
			Object.assign(service, { rules: [rule] });
			service.start();
			await vi.waitFor(() => expect(reconciliation.listenerCount('reconcileComplete')).toBe(1));
			return { service, state };
		}

		const storedCount = () => testDb.db.select().from(storageInsights).get()?.itemCount;

		afterEach(async () => {
			await getInsightsService().stop();
			reconciliation.removeAllListeners();
		});

		it.each([1, 3])('leads to one more run, for %i of them', async (triggers) => {
			const { state } = await startService();
			reconciliation.emit('reconcileComplete');
			await settle();
			expect(state.runs).toBe(1);

			// The rule has read the library already: this run cannot see the change.
			state.library = 2;
			for (let i = 0; i < triggers; i++) reconciliation.emit('reconcileComplete');
			state.reachedEnd.resolve();
			await settle();

			expect(state.runs).toBe(2);
			expect(storedCount()).toBe(2);
		});

		it('leads to one more run after a run that failed', async () => {
			const { state } = await startService();
			const { storageEvents } = await import('../StorageEvents.js');
			const emit = vi.spyOn(storageEvents, 'emitInsightsUpdated').mockImplementationOnce(() => {
				throw new Error('run failed');
			});
			reconciliation.emit('reconcileComplete');
			await settle();
			reconciliation.emit('reconcileComplete');
			state.reachedEnd.resolve();
			await settle();
			emit.mockRestore();

			expect(state.runs).toBe(2);
		});

		it('is the only reason for another run', async () => {
			const { state } = await startService();
			state.reachedEnd.resolve();
			reconciliation.emit('reconcileComplete');
			await settle();
			expect(state.runs).toBe(1);

			reconciliation.emit('reconcileComplete');
			await settle();
			expect(state.runs).toBe(2);
		});

		it('leads to no further run once the service has stopped', async () => {
			const { service, state } = await startService();
			reconciliation.emit('reconcileComplete');
			await settle();
			reconciliation.emit('reconcileComplete');
			await service.stop();
			state.reachedEnd.resolve();
			await settle();

			expect(state.runs).toBe(1);
		});

		it('leads to no further run when the service stops before that run starts', async () => {
			const { service, state } = await startService();
			const run = service.runAllRules();
			await settle();
			reconciliation.emit('reconcileComplete');
			state.reachedEnd.resolve();
			await run;
			await service.stop();
			await settle();

			expect(state.runs).toBe(1);
		});

		it('is not what a direct call during a run counts as', async () => {
			const { service, state } = await startService();
			const first = service.runAllRules();
			await settle();
			expect(await service.runAllRules()).toEqual({ findingsCount: 0, skipped: true });
			state.reachedEnd.resolve();
			expect(await first).toEqual({ findingsCount: 1, skipped: false });
			await settle();

			expect(state.runs).toBe(1);
		});
	});
});
