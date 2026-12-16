import type { MigrationDefinition } from '../migration-helpers.js';
import { ensureColumn } from '../migration-helpers.js';

/**
 * Version 213: stream placeholders.
 *
 * `movie_files.is_placeholder` / `episode_files.is_placeholder` mark a `.strm`
 * written for Stream + Download: playable now, but not a download. The import
 * replacement policy retires it when the real file lands, and presence
 * reconciliation ignores it so `has_file` stays false until then.
 *
 * `requests.stream_now` remembers the requester's choice through a pending
 * approval so the placeholder is written when the request is approved.
 */
export const migration_v213: MigrationDefinition = {
	version: 213,
	name: 'stream_placeholders',
	apply: (sqlite) => {
		ensureColumn(
			sqlite,
			'movie_files',
			'is_placeholder',
			'"is_placeholder" integer NOT NULL DEFAULT 0'
		);
		ensureColumn(
			sqlite,
			'episode_files',
			'is_placeholder',
			'"is_placeholder" integer NOT NULL DEFAULT 0'
		);
		ensureColumn(sqlite, 'requests', 'stream_now', '"stream_now" integer NOT NULL DEFAULT 0');
	}
};
