/** Adds the switch that takes an indexer out of the release feed sync. */

import { columnExists, ensureColumn, type MigrationDefinition } from '../migration-helpers.js';

export const migration_v244: MigrationDefinition = {
	version: 244,
	name: 'indexer_release_feed',
	apply: (sqlite) => {
		const added = !columnExists(sqlite, 'indexers', 'enable_release_feed');
		ensureColumn(
			sqlite,
			'indexers',
			'enable_release_feed',
			'"enable_release_feed" integer DEFAULT true'
		);
		// The feed did not ask Usenet-Crawler before, and can use hundreds of requests a
		// day, so existing accounts have to opt in. Only when the column is new: a later
		// run must not undo what the user chose.
		if (added) {
			sqlite
				.prepare(
					`UPDATE indexers SET enable_release_feed = 0 WHERE definition_id = 'usenet-crawler'`
				)
				.run();
		}
	}
};
