import type { MigrationDefinition } from '../migration-helpers.js';
import { columnExists } from '../migration-helpers.js';

/**
 * Version 234: `requests.artist_name` and `requests.primary_type`, so a music
 * request can be recognised on Deezer rows, which carry no MusicBrainz id.
 */
export const migration_v234: MigrationDefinition = {
	version: 234,
	name: 'request_album_identity',
	apply: (sqlite) => {
		for (const column of ['artist_name', 'primary_type']) {
			if (!columnExists(sqlite, 'requests', column)) {
				sqlite.prepare(`ALTER TABLE "requests" ADD COLUMN "${column}" text`).run();
			}
		}
	}
};
