import type { MigrationDefinition } from '../migration-helpers.js';

/**
 * Version 205: `tracks.stream_miss_at`.
 *
 * A stream-backed track the provider cannot match used to be indistinguishable
 * from one nobody had matched yet, so every album warm and every match pass
 * asked again: a 3.5 s search that failed the same way each time. This records
 * when the match last failed, so the warmer skips it until the retry window
 * passes and the album page can say why the track will not play.
 */
export const migration_v205: MigrationDefinition = {
	version: 205,
	name: 'track_stream_miss',
	apply: (sqlite) => {
		// A database created after this column existed in the schema already has
		// it; the migration still has to run for older ones.
		const columns = sqlite.prepare(`PRAGMA table_info("tracks")`).all() as Array<{
			name: string;
		}>;
		if (columns.length > 0 && !columns.some((column) => column.name === 'stream_miss_at')) {
			sqlite.prepare(`ALTER TABLE "tracks" ADD COLUMN "stream_miss_at" integer`).run();
		}
	}
};
