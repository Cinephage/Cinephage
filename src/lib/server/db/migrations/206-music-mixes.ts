import type { MigrationDefinition } from '../migration-helpers.js';
import { tableExists } from '../migration-helpers.js';

/**
 * Version 206: music_mixes + music_mix_items.
 *
 * A mix is a curated track sequence, not a smart list: a smart list decides what
 * to acquire, a mix decides what to play out of what is already here. The rows
 * keep the sequence stable for a day and the reason behind every track, so the
 * surface can say why a song is on the list instead of presenting an oracle.
 */
export const migration_v206: MigrationDefinition = {
	version: 206,
	name: 'music_mixes',
	apply: (sqlite) => {
		if (!tableExists(sqlite, 'music_mixes')) {
			sqlite
				.prepare(
					`CREATE TABLE "music_mixes" (
						"id" text PRIMARY KEY NOT NULL,
						"kind" text NOT NULL,
						"name" text NOT NULL,
						"subtitle" text,
						"position" integer NOT NULL DEFAULT 0,
						"seed_artist_id" text REFERENCES "artists"("id") ON DELETE SET NULL,
						"seed_track_id" text REFERENCES "tracks"("id") ON DELETE SET NULL,
						"track_count" integer NOT NULL DEFAULT 0,
						"config" text,
						"generated_at" text NOT NULL,
						"server_id" text REFERENCES "media_browser_servers"("id") ON DELETE SET NULL,
						"playlist_id" text,
						"created_at" text NOT NULL,
						"updated_at" text NOT NULL
					)`
				)
				.run();
		}
		if (!tableExists(sqlite, 'music_mix_items')) {
			sqlite
				.prepare(
					`CREATE TABLE "music_mix_items" (
						"id" text PRIMARY KEY NOT NULL,
						"mix_id" text NOT NULL REFERENCES "music_mixes"("id") ON DELETE CASCADE,
						"position" integer NOT NULL,
						"track_id" text NOT NULL REFERENCES "tracks"("id") ON DELETE CASCADE,
						"server_item_id" text NOT NULL,
						"bucket" text NOT NULL,
						"reason_artist" text,
						"reason_genre" text
					)`
				)
				.run();
		}
		sqlite
			.prepare(
				`CREATE UNIQUE INDEX IF NOT EXISTS "idx_music_mixes_kind_name" ON "music_mixes" ("kind", "name")`
			)
			.run();
		sqlite
			.prepare(
				`CREATE INDEX IF NOT EXISTS "idx_music_mixes_position" ON "music_mixes" ("kind", "position")`
			)
			.run();
		sqlite
			.prepare(
				`CREATE UNIQUE INDEX IF NOT EXISTS "idx_music_mix_items_mix_position" ON "music_mix_items" ("mix_id", "position")`
			)
			.run();
		sqlite
			.prepare(
				`CREATE INDEX IF NOT EXISTS "idx_music_mix_items_track" ON "music_mix_items" ("track_id")`
			)
			.run();
	}
};
