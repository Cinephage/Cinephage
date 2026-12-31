/** Adds the mark of a season that is only on for single episodes a Radarr/Sonarr API client asked for. */

import { ensureColumn, type MigrationDefinition } from '../migration-helpers.js';

export const migration_v241: MigrationDefinition = {
	version: 241,
	name: 'seasons_monitored_by_episode',
	apply: (sqlite) =>
		ensureColumn(
			sqlite,
			'seasons',
			'monitored_by_episode',
			'"monitored_by_episode" integer NOT NULL DEFAULT 0'
		)
};
