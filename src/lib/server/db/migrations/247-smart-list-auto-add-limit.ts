/** Adds the per-list auto-add cap to smart_lists. */

import { columnExists, tableExists, type MigrationDefinition } from '../migration-helpers.js';

export const migration_v247: MigrationDefinition = {
	version: 247,
	name: 'smart_list_auto_add_limit',
	apply: (sqlite) => {
		if (
			tableExists(sqlite, 'smart_lists') &&
			!columnExists(sqlite, 'smart_lists', 'auto_add_limit')
		) {
			sqlite.exec(
				'ALTER TABLE "smart_lists" ADD COLUMN "auto_add_limit" integer DEFAULT 10 NOT NULL'
			);
		}
	}
};
