import type { MigrationDefinition } from '../migration-helpers.js';
import { ensureColumn } from '../migration-helpers.js';

/**
 * Version 229: unmatched_files.parsed_artist - parsed artist name for an
 * unmatched music folder, alongside the existing parsedTitle/parsedYear
 * columns movie/tv unmatched rows already use.
 */
export const migration_v229: MigrationDefinition = {
	version: 229,
	name: 'add_unmatched_files_parsed_artist',
	apply: (sqlite) => {
		ensureColumn(sqlite, 'unmatched_files', 'parsed_artist', `"parsed_artist" text`);
	}
};
