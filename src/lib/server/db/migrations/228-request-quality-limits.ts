/** Per-user quality choices for requests, and the resolution ceiling they put on a title. */

import { columnExists, tableExists, type MigrationDefinition } from '../migration-helpers.js';

const COLUMNS = [
	['user_request_settings', 'selectable_scoring_profile_ids'],
	['user_request_settings', 'selectable_resolutions'],
	['user_request_settings', 'max_resolution'],
	['requests', 'max_resolution'],
	['movies', 'max_resolution'],
	['series', 'max_resolution']
] as const;

export const migration_v228: MigrationDefinition = {
	version: 228,
	name: 'request_quality_limits',
	apply: (sqlite) => {
		for (const [table, column] of COLUMNS) {
			if (!tableExists(sqlite, table) || columnExists(sqlite, table, column)) continue;
			sqlite.prepare(`ALTER TABLE "${table}" ADD COLUMN "${column}" text`).run();
		}
	}
};
