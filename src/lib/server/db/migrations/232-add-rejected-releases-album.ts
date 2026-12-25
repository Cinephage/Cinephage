import type { MigrationDefinition } from '../migration-helpers.js';
import { columnExists } from '../migration-helpers.js';

/**
 * Version 232: `rejected_releases.album_id`.
 *
 * Movies and series are found again by TMDB id. An album has none, so a rejected
 * music release has to name its album for "Override and grab" to work.
 */
export const migration_v232: MigrationDefinition = {
	version: 232,
	name: 'rejected_releases_album',
	apply: (sqlite) => {
		if (!columnExists(sqlite, 'rejected_releases', 'album_id')) {
			sqlite.prepare(`ALTER TABLE "rejected_releases" ADD COLUMN "album_id" text`).run();
		}
	}
};
