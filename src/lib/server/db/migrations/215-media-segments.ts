import type { MigrationDefinition } from '../migration-helpers.js';

/**
 * Version 215: typed media segments (intro / recap / credits / preview).
 *
 * One row per detected time range of a library file, keyed by kind + file id
 * (the same id space as playback_progress and trickplay). Derived from
 * container chapters by the playback segment service; the player reads them
 * from the playback negotiation response.
 */
export const migration_v215: MigrationDefinition = {
	version: 215,
	name: 'media_segments',
	apply: (sqlite) => {
		sqlite.exec(`
			CREATE TABLE IF NOT EXISTS "media_segments" (
				"id" text PRIMARY KEY NOT NULL,
				"kind" text NOT NULL,
				"file_id" text NOT NULL,
				"type" text NOT NULL,
				"start_sec" real NOT NULL,
				"end_sec" real NOT NULL,
				"source" text NOT NULL DEFAULT 'chapters',
				"created_at" text NOT NULL,
				"updated_at" text NOT NULL
			);
			CREATE INDEX IF NOT EXISTS "idx_media_segments_file"
				ON "media_segments" ("kind", "file_id");
		`);
	}
};
