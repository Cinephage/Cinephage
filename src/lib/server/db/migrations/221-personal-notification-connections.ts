/** Lets a notification connection belong to one user; existing ones stay instance-wide. */

import { columnExists, tableExists, type MigrationDefinition } from '../migration-helpers.js';

export const migration_v221: MigrationDefinition = {
	version: 221,
	name: 'personal_notification_connections',
	apply: (sqlite) => {
		if (
			!tableExists(sqlite, 'notification_connections') ||
			columnExists(sqlite, 'notification_connections', 'user_id')
		) {
			return;
		}
		sqlite
			.prepare(
				'ALTER TABLE "notification_connections" ADD COLUMN "user_id" text REFERENCES "user"("id") ON DELETE CASCADE'
			)
			.run();
	}
};
