/**
 * The limits for the probing of one search run.
 *
 * A run over a library whose files were never probed can come across thousands
 * of them, deep inside the comparison of releases and the grab decision. The
 * run is found through the async context, so that every way there shares one
 * limit.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { createChildLogger } from '#lib/logging/index.js';

const logger = createChildLogger({ logDomain: 'scans' as const });

/** What is left when the time is used up is probed by the next runs. */
export const MAX_PROBING_PER_RUN_MS = 30 * 60 * 1000;

interface ProbeRun {
	signal?: AbortSignal;
	spentMs: number;
	/** Files without a result: a release after the other would wait for them again. */
	unanswered: Set<string>;
}

const storage = new AsyncLocalStorage<ProbeRun>();

export function withProbeRun<T>(
	signal: AbortSignal | undefined,
	search: () => Promise<T>
): Promise<T> {
	return storage.run({ signal, spentMs: 0, unanswered: new Set() }, search);
}

/**
 * Null without a probe when the run is cancelled, has used up its time or has
 * tried the file before.
 */
export async function probeWithinRun<T>(
	fileId: string,
	probe: (signal?: AbortSignal) => Promise<T>
): Promise<T | null> {
	const run = storage.getStore();
	if (!run) return probe();
	if (run.signal?.aborted || run.spentMs >= MAX_PROBING_PER_RUN_MS) return null;
	if (run.unanswered.has(fileId)) return null;
	const start = Date.now();
	try {
		const result = await probe(run.signal);
		if (result === null) run.unanswered.add(fileId);
		return result;
	} finally {
		run.spentMs += Date.now() - start;
		if (run.spentMs >= MAX_PROBING_PER_RUN_MS) {
			logger.info('This search run has used up its time for probing library files');
		}
	}
}
