/** Creates the Live TV recordings, and the rules that record every airing of a programme. */

import type { MigrationDefinition } from '../migration-helpers.js';

export const migration_v227: MigrationDefinition = {
	version: 227,
	name: 'livetv_recordings',
	apply: (sqlite) => {
		sqlite
			.prepare(
				`CREATE TABLE IF NOT EXISTS "livetv_recording_rules" (
					"id" text PRIMARY KEY NOT NULL,
					"lineup_item_id" text NOT NULL REFERENCES "channel_lineup_items"("id") ON DELETE CASCADE,
					"title" text NOT NULL,
					"created_at" text NOT NULL
				)`
			)
			.run();
		sqlite
			.prepare(
				`CREATE TABLE IF NOT EXISTS "livetv_recordings" (
					"id" text PRIMARY KEY NOT NULL,
					"lineup_item_id" text REFERENCES "channel_lineup_items"("id") ON DELETE SET NULL,
					"rule_id" text REFERENCES "livetv_recording_rules"("id") ON DELETE SET NULL,
					"program_id" text,
					"channel_name" text NOT NULL,
					"title" text NOT NULL,
					"episode" text,
					"episode_title" text,
					"description" text,
					"start_time" text NOT NULL,
					"end_time" text NOT NULL,
					"status" text NOT NULL DEFAULT 'scheduled',
					"file_path" text,
					"size" integer NOT NULL DEFAULT 0,
					"cuts" integer NOT NULL DEFAULT 0,
					"error" text,
					"created_at" text NOT NULL
				)`
			)
			.run();
		sqlite
			.prepare(
				'CREATE UNIQUE INDEX IF NOT EXISTS "idx_livetv_recordings_airing" ON "livetv_recordings" ("lineup_item_id", "start_time")'
			)
			.run();
		sqlite
			.prepare(
				'CREATE INDEX IF NOT EXISTS "idx_livetv_recordings_status" ON "livetv_recordings" ("status", "start_time")'
			)
			.run();
	}
};
