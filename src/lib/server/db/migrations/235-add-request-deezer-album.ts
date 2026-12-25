import type { MigrationDefinition } from '../migration-helpers.js';
import { columnExists } from '../migration-helpers.js';

/**
 * Version 235: `requests.deezer_album_id`, the identity of a music request made
 * from a Deezer page, which has no MusicBrainz release-group id.
 */
export const migration_v235: MigrationDefinition = {
	version: 235,
	name: 'request_deezer_album',
	apply: (sqlite) => {
		if (!columnExists(sqlite, 'requests', 'deezer_album_id')) {
			sqlite.prepare(`ALTER TABLE "requests" ADD COLUMN "deezer_album_id" text`).run();
		}
	}
};
