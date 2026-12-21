import type Database from 'better-sqlite3';
import type { MigrationDefinition } from '../migration-helpers.js';
import { ensureColumn } from '../migration-helpers.js';

/**
 * Version 218: let embedded subtitle tracks satisfy subtitle requirements.
 *
 * Adds language_settings.count_embedded_subtitles (boolean, NOT NULL,
 * default 0). Off, only external subtitle files count, as before: turning it
 * on stops the search for languages the video already carries.
 */
export const migration_v218: MigrationDefinition = {
	version: 218,
	name: 'language_settings_count_embedded_subtitles',
	apply: (sqlite: Database.Database) => {
		ensureColumn(
			sqlite,
			'language_settings',
			'count_embedded_subtitles',
			'"count_embedded_subtitles" integer DEFAULT 0 NOT NULL'
		);
	}
};
