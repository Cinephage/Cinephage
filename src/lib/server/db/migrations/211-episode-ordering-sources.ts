import type Database from 'better-sqlite3';
import type { MigrationDefinition } from '../migration-helpers.js';
import { columnExists, ensureColumn, tableExists } from '../migration-helpers.js';

/**
 * Version 211: explicit episode-ordering sources.
 *
 * - series.episode_ordering: which numbering a series uses - 'tmdb' (TMDB's
 *   own seasons), 'tmdb_group' (the TMDB episode group in episode_group_id),
 *   or an external numbering laid over TMDB's episodes: 'tvmaze', 'tvdb'
 *   (aired order) or 'imdb' (read through OMDb). episode_group_id stays
 *   TMDB-only, so its name keeps saying what it holds.
 * - series.tvmaze_id: TVmaze has no id on TMDB, so the lookup (by TVDB or
 *   IMDb id) is done once and kept.
 * - libraries.default_episode_ordering: the numbering a TV library gives
 *   series added to it ('tmdb', 'tvmaze', 'tvdb', 'imdb').
 *
 * Every series that already has an episode group was on that group, so the
 * backfill is exact: 'tmdb_group' where episode_group_id is set, 'tmdb'
 * otherwise (the column default).
 */
export const migration_v211: MigrationDefinition = {
	version: 211,
	name: 'episode_ordering_sources',
	apply: (sqlite: Database.Database) => {
		if (tableExists(sqlite, 'series')) {
			const hadOrdering = columnExists(sqlite, 'series', 'episode_ordering');
			ensureColumn(
				sqlite,
				'series',
				'episode_ordering',
				`"episode_ordering" text DEFAULT 'tmdb' NOT NULL`
			);
			ensureColumn(sqlite, 'series', 'tvmaze_id', '"tvmaze_id" integer');
			if (!hadOrdering && columnExists(sqlite, 'series', 'episode_group_id')) {
				sqlite
					.prepare(
						`UPDATE "series" SET "episode_ordering" = 'tmdb_group'
						 WHERE "episode_group_id" IS NOT NULL AND "episode_group_id" <> ''`
					)
					.run();
			}
		}

		ensureColumn(
			sqlite,
			'libraries',
			'default_episode_ordering',
			`"default_episode_ordering" text DEFAULT 'tmdb' NOT NULL`
		);
	}
};
