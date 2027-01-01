/** Adds the per-user listening smart-list owner and music song item identity. */

import { columnExists, tableExists, type MigrationDefinition } from '../migration-helpers.js';

export const migration_v246: MigrationDefinition = {
	version: 246,
	name: 'smart_list_listening_source',
	apply: (sqlite) => {
		if (tableExists(sqlite, 'smart_lists') && !columnExists(sqlite, 'smart_lists', 'user_id')) {
			sqlite.exec('ALTER TABLE "smart_lists" ADD COLUMN "user_id" text');
		}
		if (tableExists(sqlite, 'smart_lists')) {
			sqlite.exec(`CREATE INDEX IF NOT EXISTS "idx_smart_lists_user" ON "smart_lists" ("user_id")`);
		}

		if (tableExists(sqlite, 'smart_list_items')) {
			if (!columnExists(sqlite, 'smart_list_items', 'music_item_kind')) {
				sqlite.exec('ALTER TABLE "smart_list_items" ADD COLUMN "music_item_kind" text');
			}
			if (!columnExists(sqlite, 'smart_list_items', 'release_group_mbid')) {
				sqlite.exec('ALTER TABLE "smart_list_items" ADD COLUMN "release_group_mbid" text');
			}
		}
	}
};
