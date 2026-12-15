import type { MigrationDefinition } from '../migration-helpers.js';
import { ensureColumn } from '../migration-helpers.js';

/**
 * Version 212: requests.scoring_profile_id.
 *
 * The quality profile a requester picked from the admin-approved list. NULL
 * means "no choice": approval falls back to the library's profile, then the
 * default one - the behavior every request had before this column existed.
 * No foreign key: a profile deleted while the request waits is detected at
 * approval time and degrades to the same fallback.
 */
export const migration_v212: MigrationDefinition = {
	version: 212,
	name: 'requests_scoring_profile_id',
	apply: (sqlite) => {
		ensureColumn(sqlite, 'requests', 'scoring_profile_id', '"scoring_profile_id" text');
	}
};
