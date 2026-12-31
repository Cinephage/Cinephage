/** Housekeeping for Better Auth session rows: they are credentials, not user-visible devices. */

import { and, eq, lt } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { session } from '#lib/server/db/schema.js';
import { createChildLogger } from '#lib/logging/index.js';

const logger = createChildLogger({ module: 'SessionMaintenance', logDomain: 'auth' });
const PRUNE_INTERVAL_MS = 6 * 60 * 60 * 1000;

export type SessionPruneNow = Date | number | string;

function isoNow(now?: SessionPruneNow): string {
	const value = now === undefined ? Date.now() : now;
	return new Date(value).toISOString();
}

/** Deletes every session row whose expiresAt is older than now (ISO Z string compare). */
export function pruneExpiredAuthSessions(now?: SessionPruneNow): number {
	const cutoff = isoNow(now);
	const result = db.delete(session).where(lt(session.expiresAt, cutoff)).run();
	return Number(result.changes ?? 0);
}

/** Deletes the caller's own expired session rows (GET /api/devices housekeeping). */
export function pruneExpiredAuthSessionsForUser(userId: string, now?: SessionPruneNow): number {
	const cutoff = isoNow(now);
	const result = db
		.delete(session)
		.where(and(eq(session.userId, userId), lt(session.expiresAt, cutoff)))
		.run();
	return Number(result.changes ?? 0);
}

let prunerStarted = false;

/** Starts the 6 hourly prune loop and runs one initial pass, once per process. */
export function startAuthSessionPruner(): void {
	if (prunerStarted) return;
	prunerStarted = true;

	const run = () => {
		try {
			const removed = pruneExpiredAuthSessions();
			if (removed > 0) {
				logger.info({ removed }, '[SessionMaintenance] Pruned expired auth sessions');
			}
		} catch (error) {
			logger.warn(
				{ err: error instanceof Error ? error : undefined },
				'[SessionMaintenance] Failed to prune expired auth sessions'
			);
		}
	};

	run();
	const timer = setInterval(run, PRUNE_INTERVAL_MS);
	timer.unref?.();
}
