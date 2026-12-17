import type { MigrationDefinition } from '../migration-helpers.js';

/**
 * Version 214: server-owned playback progress.
 *
 * One row per (user, kind, file): resume position, duration, completed flag and
 * the client playback session sequence used to drop stale (arrived-late)
 * progress reports. Jellyfin's UserItemData.PlaybackPositionTicks equivalent;
 * the player still keeps its localStorage copy for instant UI.
 */
export const migration_v214: MigrationDefinition = {
	version: 214,
	name: 'playback_progress',
	apply: (sqlite) => {
		sqlite.exec(`
			CREATE TABLE IF NOT EXISTS "playback_progress" (
				"user_id" text NOT NULL REFERENCES "user"("id") ON DELETE CASCADE,
				"kind" text NOT NULL,
				"file_id" text NOT NULL,
				"position_ms" integer NOT NULL DEFAULT 0,
				"duration_ms" integer NOT NULL DEFAULT 0,
				"completed" integer NOT NULL DEFAULT 0,
				"client_session_id" text,
				"report_seq" integer NOT NULL DEFAULT 0,
				"updated_at" text NOT NULL,
				"created_at" text NOT NULL,
				PRIMARY KEY ("user_id", "kind", "file_id")
			);
			CREATE INDEX IF NOT EXISTS "idx_playback_progress_user_updated"
				ON "playback_progress" ("user_id", "updated_at");
		`);
	}
};
