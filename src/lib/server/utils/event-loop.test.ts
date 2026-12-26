import { describe, it, expect, vi } from 'vitest';
import { startTurnCounter } from '../../../test/event-loop.js';
import { createEventLoopPacer, EVENT_LOOP_BUDGET_MS } from './event-loop.js';

function setup(awayMs = 0) {
	let clock = 1000;
	const nextTurn = vi.fn(async () => {
		clock += awayMs;
	});
	const pacer = createEventLoopPacer({ budgetMs: 10, now: () => clock, nextTurn });
	return { pacer, nextTurn, work: (ms: number) => (clock += ms) };
}

describe('createEventLoopPacer', () => {
	it('keeps going until the budget is used up, then yields once', async () => {
		const { pacer, nextTurn, work } = setup();

		work(9);
		expect(pacer.isDue()).toBe(false);
		await pacer.yieldIfDue();
		expect(nextTurn).not.toHaveBeenCalled();

		work(1);
		expect(pacer.isDue()).toBe(true);
		await pacer.yieldIfDue();
		await pacer.yieldIfDue();
		expect(nextTurn).toHaveBeenCalledTimes(1);
	});

	it('starts the next budget when it gets the turn back, not when it gave it away', async () => {
		const { pacer, nextTurn, work } = setup(500);

		work(10);
		await pacer.yieldIfDue();
		expect(pacer.isDue()).toBe(false);

		work(9);
		await pacer.yieldIfDue();
		expect(nextTurn).toHaveBeenCalledTimes(1);
	});

	it('counts time, not calls: one long item is enough', async () => {
		const { pacer, nextTurn, work } = setup();
		work(400);
		await pacer.yieldIfDue();
		expect(nextTurn).toHaveBeenCalledTimes(1);
	});

	it('gives the real event loop a turn by default', async () => {
		let clock = 0;
		const pacer = createEventLoopPacer({ now: () => clock });
		const counter = startTurnCounter();
		try {
			clock += EVENT_LOOP_BUDGET_MS - 1;
			await pacer.yieldIfDue();
			expect(counter.turns).toBe(0);

			for (let i = 1; i <= 3; i++) {
				clock += EVENT_LOOP_BUDGET_MS;
				await pacer.yieldIfDue();
				expect(counter.turns).toBe(i);
			}
		} finally {
			counter.stop();
		}
	});
});
