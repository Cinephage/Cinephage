export interface TurnCounter {
	/** Turns the event loop has taken since the counter started. */
	readonly turns: number;
	stop(): void;
}

/**
 * Counts turns of the event loop, one `setImmediate` after the other. Work that
 * sees the same number twice was not interrupted in between, whatever the speed
 * of the machine.
 */
export function startTurnCounter(onTurn?: () => void): TurnCounter {
	let turns = 0;
	let running = true;
	const tick = () => {
		if (!running) return;
		turns++;
		onTurn?.();
		setImmediate(tick);
	};
	setImmediate(tick);
	return {
		get turns() {
			return turns;
		},
		stop() {
			running = false;
		}
	};
}

/** The most entries in a row that carry the same turn number. */
export function longestRunWithinOneTurn(turnOfEachStep: number[]): number {
	let longest = 0;
	let current = 0;
	turnOfEachStep.forEach((turn, i) => {
		current = i > 0 && turn === turnOfEachStep[i - 1] ? current + 1 : 1;
		longest = Math.max(longest, current);
	});
	return longest;
}
