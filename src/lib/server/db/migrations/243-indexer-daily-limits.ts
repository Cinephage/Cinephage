/** Adds the daily request and grab limits of an indexer, and the counts of the current day. */

import { ensureColumn, type MigrationDefinition } from '../migration-helpers.js';

export const migration_v243: MigrationDefinition = {
	version: 243,
	name: 'indexer_daily_limits',
	apply: (sqlite) => {
		ensureColumn(sqlite, 'indexers', 'daily_request_limit', '"daily_request_limit" integer');
		ensureColumn(sqlite, 'indexers', 'daily_grab_limit', '"daily_grab_limit" integer');
		ensureColumn(sqlite, 'indexer_status', 'usage_day', '"usage_day" text');
		ensureColumn(
			sqlite,
			'indexer_status',
			'requests_today',
			'"requests_today" integer NOT NULL DEFAULT 0'
		);
		ensureColumn(
			sqlite,
			'indexer_status',
			'grabs_today',
			'"grabs_today" integer NOT NULL DEFAULT 0'
		);
	}
};
