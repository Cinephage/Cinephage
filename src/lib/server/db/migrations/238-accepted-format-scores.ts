/** Adds the formats whose score came with an app update an admin accepted. */

import { ensureColumn, type MigrationDefinition } from '../migration-helpers.js';

export const migration_v238: MigrationDefinition = {
	version: 238,
	name: 'accepted_format_scores',
	apply: (sqlite) =>
		ensureColumn(sqlite, 'scoring_profiles', 'accepted_format_ids', '"accepted_format_ids" text')
};
