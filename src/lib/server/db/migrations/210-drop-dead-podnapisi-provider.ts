import type Database from 'better-sqlite3';
import type { MigrationDefinition } from '../migration-helpers.js';

/**
 * Version 210: drop the Podnapisi provider.
 *
 * Podnapisi is gone: since around March 2026 its zone publishes no address at
 * all (no A or AAAA record from any of its nameservers, and its own
 * nameservers no longer resolve), so every search failed with a connection
 * error. The implementation is removed from the registry, and this clears the
 * rows an instance still holds, which would otherwise show a provider that can
 * never be created.
 *
 * Nothing else references the rows: subtitle history stores provider_name as
 * text, not a foreign key.
 */
export const migration_v210: MigrationDefinition = {
	version: 210,
	name: 'drop_dead_podnapisi_provider',
	apply: (sqlite: Database.Database) => {
		sqlite.prepare("DELETE FROM subtitle_providers WHERE implementation = 'podnapisi'").run();
	}
};
