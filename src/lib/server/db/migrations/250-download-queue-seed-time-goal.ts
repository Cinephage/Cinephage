/**
 * Migration 250: Download queue seed time goal
 *
 * Adds `download_queue.seed_time_goal`: the minutes of seeding asked of a
 * torrent when it was grabbed. Deluge cannot stop at a time, so the monitor
 * needs the goal to know when such a torrent may go. Existing rows keep NULL:
 * what their tracker asked was never recorded, so they are left alone.
 */

import { ensureColumn, tableExists, type MigrationDefinition } from '../migration-helpers.js';

export const migration_v250: MigrationDefinition = {
	version: 250,
	name: 'download_queue_seed_time_goal',
	apply: (sqlite) => {
		if (tableExists(sqlite, 'download_queue')) {
			ensureColumn(sqlite, 'download_queue', 'seed_time_goal', '"seed_time_goal" integer');
		}
	}
};
