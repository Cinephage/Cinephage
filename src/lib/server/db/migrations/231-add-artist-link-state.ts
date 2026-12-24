import type { MigrationDefinition } from '../migration-helpers.js';
import { ensureColumn } from '../migration-helpers.js';

/**
 * Version 231: artists.link_state - how automatic MusicBrainz linking left an
 * artist without an id: 'unmatched' (no proof found) or 'declined' (unlinked by
 * hand, so never linked automatically again). NULL = not tried.
 */
export const migration_v231: MigrationDefinition = {
	version: 231,
	name: 'add_artist_link_state',
	apply: (sqlite) => {
		ensureColumn(sqlite, 'artists', 'link_state', `"link_state" text`);
	}
};
