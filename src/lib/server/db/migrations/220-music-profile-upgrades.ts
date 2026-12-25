/** Adds the rung up to which a music profile replaces files an album already has. */

import { columnExists, tableExists, type MigrationDefinition } from '../migration-helpers.js';

export const migration_v220: MigrationDefinition = {
	version: 220,
	name: 'music_profile_upgrades',
	apply: (sqlite) => {
		if (
			tableExists(sqlite, 'scoring_profiles') &&
			!columnExists(sqlite, 'scoring_profiles', 'music_upgrade_until')
		) {
			sqlite
				.prepare('ALTER TABLE "scoring_profiles" ADD COLUMN "music_upgrade_until" integer')
				.run();
		}
	}
};
