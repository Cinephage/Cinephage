import type Database from 'better-sqlite3';
import type { MigrationDefinition } from '../migration-helpers.js';
import { ensureColumn } from '../migration-helpers.js';

/**
 * Version 219: keep the tracker's seeding rule of a release that waits.
 *
 * Adds pending_releases.minimum_ratio and .minimum_seed_time (minutes), both
 * nullable. Without them a release held back by a delay profile was grabbed
 * without the rule its indexer announced, and could stop seeding too early.
 */
export const migration_v219: MigrationDefinition = {
	version: 219,
	name: 'pending_release_seeding_rule',
	apply: (sqlite: Database.Database) => {
		ensureColumn(sqlite, 'pending_releases', 'minimum_ratio', '"minimum_ratio" real');
		ensureColumn(sqlite, 'pending_releases', 'minimum_seed_time', '"minimum_seed_time" integer');
	}
};
