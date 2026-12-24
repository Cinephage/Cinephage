/** Creates the table of problems users report on a title. */

import type { MigrationDefinition } from '../migration-helpers.js';

export const migration_v222: MigrationDefinition = {
	version: 222,
	name: 'media_reports',
	apply: (sqlite) => {
		sqlite
			.prepare(
				`CREATE TABLE IF NOT EXISTS "media_reports" (
					"id" text PRIMARY KEY NOT NULL,
					"movie_id" text REFERENCES "movies"("id") ON DELETE CASCADE,
					"series_id" text REFERENCES "series"("id") ON DELETE CASCADE,
					"album_id" text REFERENCES "albums"("id") ON DELETE CASCADE,
					"season_number" integer,
					"episode_number" integer,
					"kind" text NOT NULL,
					"message" text,
					"status" text NOT NULL DEFAULT 'open',
					"answer" text,
					"reported_by" text NOT NULL REFERENCES "user"("id") ON DELETE CASCADE,
					"closed_by" text REFERENCES "user"("id") ON DELETE SET NULL,
					"created_at" text NOT NULL,
					"closed_at" text
				)`
			)
			.run();
		sqlite
			.prepare(
				'CREATE INDEX IF NOT EXISTS "idx_media_reports_status" ON "media_reports" ("status", "created_at")'
			)
			.run();
		sqlite
			.prepare(
				'CREATE INDEX IF NOT EXISTS "idx_media_reports_reporter" ON "media_reports" ("reported_by", "status")'
			)
			.run();
	}
};
