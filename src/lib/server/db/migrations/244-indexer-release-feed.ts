/** Adds the switch that takes an indexer out of the release feed sync. */

import { ensureColumn, type MigrationDefinition } from '../migration-helpers.js';

export const migration_v244: MigrationDefinition = {
	version: 244,
	name: 'indexer_release_feed',
	apply: (sqlite) =>
		ensureColumn(
			sqlite,
			'indexers',
			'enable_release_feed',
			'"enable_release_feed" integer DEFAULT true'
		)
};
