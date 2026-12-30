/**
 * Counts the requests and grabs of an indexer per day, so that a daily limit
 * set by the user is kept.
 *
 * Only indexers with a limit are counted. A day ends at midnight UTC, the same
 * moment at which an indexer that reported a used up quota is tried again. The
 * counts are stored: a restart must not hand out a second allowance.
 */

import { eq } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { indexerStatus } from '#lib/server/db/schema.js';
import { createChildLogger } from '#lib/logging/index.js';

const log = createChildLogger({ module: 'DailyUsage', logDomain: 'indexers' });

export type DailyUsageKind = 'requests' | 'grabs';

export interface DailyUsage {
	requests: number;
	grabs: number;
}

/** The user's own limit is used up. Says nothing about the health of the indexer. */
export class DailyLimitReachedError extends Error {
	constructor(kind: DailyUsageKind, limit: number) {
		super(`Daily ${kind === 'grabs' ? 'grab' : 'request'} limit of ${limit} reached`);
		this.name = 'DailyLimitReachedError';
	}
}

const utcDay = () => new Date().toISOString().slice(0, 10);

const usageByIndexer = new Map<string, DailyUsage & { day: string }>();

function current(indexerId: string): DailyUsage & { day: string } {
	const day = utcDay();
	let usage = usageByIndexer.get(indexerId);
	if (!usage) {
		const row = db
			.select({
				day: indexerStatus.usageDay,
				requests: indexerStatus.requestsToday,
				grabs: indexerStatus.grabsToday
			})
			.from(indexerStatus)
			.where(eq(indexerStatus.indexerId, indexerId))
			.get();
		usage = { day: row?.day ?? day, requests: row?.requests ?? 0, grabs: row?.grabs ?? 0 };
		usageByIndexer.set(indexerId, usage);
	}
	if (usage.day !== day) {
		usage.day = day;
		usage.requests = 0;
		usage.grabs = 0;
	}
	return usage;
}

function store(indexerId: string, usage: DailyUsage & { day: string }): void {
	const values = {
		usageDay: usage.day,
		requestsToday: usage.requests,
		grabsToday: usage.grabs
	};
	try {
		db.insert(indexerStatus)
			.values({ indexerId, ...values })
			.onConflictDoUpdate({ target: indexerStatus.indexerId, set: values })
			.run();
	} catch (error) {
		// An indexer that is tested before it is saved has no row to belong to.
		log.debug({ indexerId, err: error }, 'Could not store the daily usage');
	}
}

export function getDailyUsage(indexerId: string): DailyUsage {
	const { requests, grabs } = current(indexerId);
	return { requests, grabs };
}

export function isDailyLimitReached(
	indexerId: string,
	kind: DailyUsageKind,
	limit: number | null | undefined
): boolean {
	return !!limit && current(indexerId)[kind] >= limit;
}

/**
 * Count one request or grab before it is made, so that parallel searches cannot
 * pass the limit together. Without a limit nothing is counted.
 *
 * @returns gives the place back, for a request that was never sent
 * @throws DailyLimitReachedError when the limit is used up
 */
export function claimDailyUsage(
	indexerId: string,
	kind: DailyUsageKind,
	limit: number | null | undefined
): () => void {
	if (!limit) return () => {};

	const usage = current(indexerId);
	if (usage[kind] >= limit) throw new DailyLimitReachedError(kind, limit);
	usage[kind]++;
	store(indexerId, usage);

	const { day } = usage;
	return () => {
		const now = current(indexerId);
		if (now.day !== day || now[kind] === 0) return;
		now[kind]--;
		store(indexerId, now);
	};
}

/** Forget the counts held in memory. For tests. */
export function resetDailyUsageCache(): void {
	usageByIndexer.clear();
}
