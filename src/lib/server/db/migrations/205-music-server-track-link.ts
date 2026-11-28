import type { MigrationDefinition } from '../migration-helpers.js';
import { columnExists } from '../migration-helpers.js';

/**
 * Version 205: media_server_synced_items.track_id.
 *
 * A media server describes an audio item by its own id, title, album artist,
 * album and duration; the library knows the same recording as a `tracks` row.
 * Nothing joined the two, so a play count could arrive and still be unusable:
 * no surface could tell which library track was played. The column is the join,
 * filled by the stats sync (`music/server-track-link.ts`) and cleared by the FK
 * when the track goes away.
 */
export const migration_v205: MigrationDefinition = {
	version: 205,
	name: 'music_server_track_link',
	apply: (sqlite) => {
		if (!columnExists(sqlite, 'media_server_synced_items', 'track_id')) {
			sqlite
				.prepare(
					`ALTER TABLE "media_server_synced_items" ADD COLUMN "track_id" text REFERENCES "tracks"("id") ON DELETE SET NULL`
				)
				.run();
		}
		sqlite
			.prepare(
				`CREATE INDEX IF NOT EXISTS "idx_synced_items_track" ON "media_server_synced_items" ("track_id")`
			)
			.run();
	}
};
