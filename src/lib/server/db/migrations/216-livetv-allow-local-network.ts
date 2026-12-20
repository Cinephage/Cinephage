import type { MigrationDefinition } from '../migration-helpers.js';
import { ensureColumn } from '../migration-helpers.js';

/**
 * Version 216: per-account opt-in to allow a Live TV account's streams to
 * resolve to an RFC1918 LAN address at stream time. Default off - playlist
 * and EPG sync were never restricted to public ranges, but the stream path
 * rejects any private address unless this is enabled for that account.
 */
export const migration_v216: MigrationDefinition = {
	version: 216,
	name: 'livetv_allow_local_network',
	apply: (sqlite) => {
		ensureColumn(
			sqlite,
			'livetv_accounts',
			'allow_local_network',
			`"allow_local_network" integer DEFAULT 0 NOT NULL`
		);
	}
};
