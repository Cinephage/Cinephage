/** Where a user's authenticator secret and recovery codes are kept (better-auth's two-factor plugin). */

import {
	convergeTwoFactorSchema,
	createBetterAuthIndexes,
	createBetterAuthTables,
	tableExists,
	type MigrationDefinition
} from '../migration-helpers.js';

export const migration_v226: MigrationDefinition = {
	version: 226,
	name: 'two_factor',
	apply: (sqlite) => {
		if (!tableExists(sqlite, 'user')) return;
		createBetterAuthTables(sqlite);
		convergeTwoFactorSchema(sqlite);
		createBetterAuthIndexes(sqlite);
	}
};
