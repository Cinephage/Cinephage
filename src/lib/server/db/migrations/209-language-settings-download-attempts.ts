import type Database from 'better-sqlite3';
import type { MigrationDefinition } from '../migration-helpers.js';
import { ensureColumn } from '../migration-helpers.js';

/**
 * Version 209: how many subtitle candidates one requirement may try.
 *
 * Adds language_settings.max_download_attempts (integer, NOT NULL, default 3).
 * When a subtitle download fails - a season pack with no entry for the
 * episode, an archive that will not open - the search now falls through to
 * the next candidate, and every attempt costs a provider download. This
 * column is where an instance decides how far that may go; 3 keeps the
 * behaviour the fallback shipped with.
 */
export const migration_v209: MigrationDefinition = {
	version: 209,
	name: 'language_settings_download_attempts',
	apply: (sqlite: Database.Database) => {
		ensureColumn(
			sqlite,
			'language_settings',
			'max_download_attempts',
			'"max_download_attempts" integer DEFAULT 3 NOT NULL'
		);
	}
};
