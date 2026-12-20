/** Enforces one stored media segment per (kind, file_id, type, start_sec). */

import type { MigrationDefinition } from '../migration-helpers.js';

export const migration_v217: MigrationDefinition = {
	version: 217,
	name: 'media_segments_unique',
	apply(sqlite) {
		sqlite.exec(`
			DELETE FROM "media_segments"
			WHERE rowid NOT IN (
				SELECT MIN(rowid) FROM "media_segments"
				GROUP BY "kind", "file_id", "type", "start_sec"
			);
			CREATE UNIQUE INDEX IF NOT EXISTS "idx_media_segments_unique"
				ON "media_segments" ("kind", "file_id", "type", "start_sec");
		`);
	}
};
