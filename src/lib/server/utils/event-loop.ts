/**
 * Long synchronous work (parsing thousands of release names, one small query
 * per library item) shares the one event loop with every request and running
 * stream. One `setImmediate` lets each of them take a single step, and a
 * request needs a dozen or more, so what counts is not that a loop yields but
 * how much time passes between two yields. A yield every N items does not
 * bound that time; this does.
 */

/** Longest stretch of work between two turns of the event loop. */
export const EVENT_LOOP_BUDGET_MS = 5;

export interface EventLoopPacer {
	/** Whether the budget is used up. For synchronous blocks, e.g. a transaction. */
	isDue(): boolean;
	/** Give the event loop one turn if the budget is used up. Call it after every item. */
	yieldIfDue(): Promise<void>;
}

export interface EventLoopPacerOptions {
	budgetMs?: number;
	/** Monotonic clock in milliseconds. */
	now?: () => number;
	/** Resolves after the event loop had a turn. */
	nextTurn?: () => Promise<void>;
}

/** Make one per loop: the budget runs from here, then from the end of each yield. */
export function createEventLoopPacer({
	budgetMs = EVENT_LOOP_BUDGET_MS,
	now = () => performance.now(),
	nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve))
}: EventLoopPacerOptions = {}): EventLoopPacer {
	let sliceStart = now();
	const isDue = () => now() - sliceStart >= budgetMs;

	return {
		isDue,
		async yieldIfDue() {
			if (!isDue()) return;
			await nextTurn();
			sliceStart = now();
		}
	};
}
