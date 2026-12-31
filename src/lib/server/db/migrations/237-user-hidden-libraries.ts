/** Creates the table of libraries an admin hides from an account. */

import type { MigrationDefinition } from '../migration-helpers.js';

export const migration_v237: MigrationDefinition = {
	version: 237,
	name: 'user_hidden_libraries',
	apply: (sqlite) => {
		sqlite
			.prepare(
				`CREATE TABLE IF NOT EXISTS "user_hidden_libraries" (
					"user_id" text NOT NULL REFERENCES "user"("id") ON DELETE CASCADE,
					"library_id" text NOT NULL REFERENCES "libraries"("id") ON DELETE CASCADE,
					PRIMARY KEY ("user_id", "library_id")
				)`
			)
			.run();
	}
};
