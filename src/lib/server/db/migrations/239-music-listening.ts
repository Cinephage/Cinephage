import type { MigrationDefinition } from '../migration-helpers.js';
import { columnExists } from '../migration-helpers.js';

/**
 * Version 239: the music listening layer.
 *
 * `track_files` gains EBU R128 loudness facts (`integrated_lufs`,
 * `true_peak_dbfs`, `loudness_range_lu`, `analyzed_at`) so playback can level
 * tracks to the -18 LUFS ReplayGain reference and show a Signal Path sheet.
 *
 * New tables: `music_lyrics` (cached LRCLIB answers, misses included),
 * `music_play_state` (per-user play count, last played, resume position),
 * `music_playlists` and `music_playlist_items` (server-owned user playlists,
 * owner decision 2026-12-21).
 */
export const migration_v239: MigrationDefinition = {
	version: 239,
	name: 'music_listening',
	apply: (sqlite) => {
		const trackFileColumns: Array<[string, string]> = [
			['integrated_lufs', 'real'],
			['true_peak_dbfs', 'real'],
			['loudness_range_lu', 'real'],
			['analyzed_at', 'integer']
		];
		for (const [column, type] of trackFileColumns) {
			if (!columnExists(sqlite, 'track_files', column)) {
				sqlite.prepare(`ALTER TABLE "track_files" ADD COLUMN "${column}" ${type}`).run();
			}
		}

		sqlite.exec(`CREATE TABLE IF NOT EXISTS "music_lyrics" (
			"track_id" text PRIMARY KEY NOT NULL REFERENCES "tracks"("id") ON DELETE CASCADE,
			"source" text NOT NULL,
			"plain" text,
			"synced" text,
			"instrumental" integer NOT NULL DEFAULT 0,
			"fetched_at" integer NOT NULL
		)`);

		sqlite.exec(`CREATE TABLE IF NOT EXISTS "music_play_state" (
			"user_id" text NOT NULL REFERENCES "user"("id") ON DELETE CASCADE,
			"track_id" text NOT NULL REFERENCES "tracks"("id") ON DELETE CASCADE,
			"position_ms" integer NOT NULL DEFAULT 0,
			"duration_ms" integer NOT NULL DEFAULT 0,
			"completed" integer NOT NULL DEFAULT 0,
			"play_count" integer NOT NULL DEFAULT 0,
			"first_played_at" text,
			"last_played_at" text NOT NULL,
			"client_session_id" text,
			"report_seq" integer NOT NULL DEFAULT 0,
			PRIMARY KEY ("user_id", "track_id")
		)`);
		sqlite.exec(
			`CREATE INDEX IF NOT EXISTS "idx_music_play_state_user_last" ON "music_play_state" ("user_id", "last_played_at")`
		);
		sqlite.exec(
			`CREATE INDEX IF NOT EXISTS "idx_music_play_state_user_track" ON "music_play_state" ("user_id", "track_id")`
		);

		sqlite.exec(`CREATE TABLE IF NOT EXISTS "music_playlists" (
			"id" text PRIMARY KEY NOT NULL,
			"owner_user_id" text NOT NULL REFERENCES "user"("id") ON DELETE CASCADE,
			"name" text NOT NULL,
			"description" text,
			"rule_json" text,
			"refresh_cadence" text,
			"last_refreshed_at" integer,
			"next_refresh_at" integer,
			"visibility" text NOT NULL DEFAULT 'private' CHECK ("visibility" IN ('private', 'household', 'public_link')),
			"cover_album_id" text,
			"created_at" text NOT NULL,
			"updated_at" text NOT NULL
		)`);
		sqlite.exec(
			`CREATE INDEX IF NOT EXISTS "idx_music_playlists_owner_updated" ON "music_playlists" ("owner_user_id", "updated_at")`
		);

		sqlite.exec(`CREATE TABLE IF NOT EXISTS "music_playlist_items" (
			"playlist_id" text NOT NULL REFERENCES "music_playlists"("id") ON DELETE CASCADE,
			"position" integer NOT NULL,
			"track_id" text NOT NULL REFERENCES "tracks"("id") ON DELETE CASCADE,
			"added_by" text,
			"added_at" text NOT NULL,
			"locked" integer NOT NULL DEFAULT 0,
			"explanation" text,
			"source" text,
			PRIMARY KEY ("playlist_id", "position")
		)`);
		sqlite.exec(
			`CREATE INDEX IF NOT EXISTS "idx_music_playlist_items_track" ON "music_playlist_items" ("track_id")`
		);
	}
};
