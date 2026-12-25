/** Adds storage for optional DVR metadata on existing EPG programme rows. */

import { columnExists, tableExists, type MigrationDefinition } from '../migration-helpers.js';

export const migration_v206: MigrationDefinition = {
	version: 206,
	name: 'epg_dvr_metadata',
	apply: (sqlite) => {
		if (
			tableExists(sqlite, 'epg_programs') &&
			!columnExists(sqlite, 'epg_programs', 'dvr_metadata')
		) {
			sqlite.prepare('ALTER TABLE "epg_programs" ADD COLUMN "dvr_metadata" text').run();
		}
	}
};
