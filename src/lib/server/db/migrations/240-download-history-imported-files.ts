/** Adds the source path, library path and episodes of every imported file to download_history. */

import { ensureColumn, type MigrationDefinition } from '../migration-helpers.js';

export const migration_v240: MigrationDefinition = {
	version: 240,
	name: 'download_history_imported_files',
	apply: (sqlite) =>
		ensureColumn(sqlite, 'download_history', 'imported_files', '"imported_files" text')
};
