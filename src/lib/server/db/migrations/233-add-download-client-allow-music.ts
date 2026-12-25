import type { MigrationDefinition } from '../migration-helpers.js';
import { columnExists } from '../migration-helpers.js';

/**
 * Version 233: `download_clients.allow_music`, the music counterpart of the
 * movie and TV content toggles on debrid clients. Existing clients allow it.
 */
export const migration_v233: MigrationDefinition = {
	version: 233,
	name: 'download_client_allow_music',
	apply: (sqlite) => {
		if (!columnExists(sqlite, 'download_clients', 'allow_music')) {
			sqlite
				.prepare(`ALTER TABLE "download_clients" ADD COLUMN "allow_music" integer DEFAULT 1`)
				.run();
		}
	}
};
