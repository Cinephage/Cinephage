/** Adds media_likes: one row per (user, media kind, media id) the account liked. */

import { tableExists, type MigrationDefinition } from '../migration-helpers.js';

export const migration_v248: MigrationDefinition = {
	version: 248,
	name: 'media_likes',
	apply: (sqlite) => {
		if (!tableExists(sqlite, 'media_likes')) {
			sqlite.exec(`
				CREATE TABLE "media_likes" (
					"id" text PRIMARY KEY NOT NULL,
					"user_id" text NOT NULL REFERENCES "user"("id") ON DELETE CASCADE,
					"media_kind" text NOT NULL,
					"media_id" text NOT NULL,
					"created_at" text NOT NULL
				)
			`);
		}
		sqlite.exec(
			`CREATE UNIQUE INDEX IF NOT EXISTS "idx_media_likes_user_media" ON "media_likes" ("user_id", "media_kind", "media_id")`
		);
		sqlite.exec(
			`CREATE INDEX IF NOT EXISTS "idx_media_likes_user_kind" ON "media_likes" ("user_id", "media_kind")`
		);
	}
};
