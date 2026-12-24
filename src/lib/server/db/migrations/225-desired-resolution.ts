/** The one resolution a request asks for, and the one a show is limited to. */

import { columnExists, tableExists, type MigrationDefinition } from '../migration-helpers.js';

export const migration_v225: MigrationDefinition = {
	version: 225,
	name: 'desired_resolution',
	apply: (sqlite) => {
		for (const table of ['requests', 'series']) {
			if (!tableExists(sqlite, table) || columnExists(sqlite, table, 'desired_resolution'))
				continue;
			sqlite.prepare(`ALTER TABLE "${table}" ADD COLUMN "desired_resolution" text`).run();
		}
	}
};
