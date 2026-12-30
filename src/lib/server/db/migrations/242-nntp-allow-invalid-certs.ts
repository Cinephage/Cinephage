/** Adds the opt-in to skip NNTP TLS certificate verification for self-signed servers. */

import { ensureColumn, type MigrationDefinition } from '../migration-helpers.js';

export const migration_v242: MigrationDefinition = {
	version: 242,
	name: 'nntp_allow_invalid_certs',
	apply: (sqlite) =>
		ensureColumn(
			sqlite,
			'nntp_servers',
			'allow_invalid_certs',
			'"allow_invalid_certs" integer NOT NULL DEFAULT false'
		)
};
