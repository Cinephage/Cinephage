import type { MigrationDefinition } from '../migration-helpers.js';

/**
 * Version 230: music_catalog_artists / music_catalog_albums - a compressed copy
 * of what MusicBrainz says about library artists, so their Discover pages do
 * not wait on its one-request-per-second limit.
 */
export const migration_v230: MigrationDefinition = {
	version: 230,
	name: 'add_music_catalog_cache',
	apply: (sqlite) => {
		sqlite.exec(`CREATE TABLE IF NOT EXISTS "music_catalog_artists" (
			"mbid" text PRIMARY KEY NOT NULL,
			"payload" blob NOT NULL,
			"fetched_at" text NOT NULL
		)`);
		sqlite.exec(`CREATE TABLE IF NOT EXISTS "music_catalog_albums" (
			"release_group_mbid" text PRIMARY KEY NOT NULL,
			"artist_mbid" text NOT NULL,
			"payload" blob NOT NULL,
			"fetched_at" text NOT NULL
		)`);
		sqlite.exec(
			`CREATE INDEX IF NOT EXISTS "idx_music_catalog_albums_artist" ON "music_catalog_albums" ("artist_mbid")`
		);
	}
};
