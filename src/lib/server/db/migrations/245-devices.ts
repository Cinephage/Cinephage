/** Adds the user-visible devices table and the session.deviceId link. */

import { columnExists, tableExists, type MigrationDefinition } from '../migration-helpers.js';

export const migration_v245: MigrationDefinition = {
	version: 245,
	name: 'devices_and_session_device_id',
	apply: (sqlite) => {
		if (!tableExists(sqlite, 'devices')) {
			sqlite.exec(`
				CREATE TABLE "devices" (
					"id" text PRIMARY KEY NOT NULL,
					"userId" text NOT NULL REFERENCES "user"("id") ON DELETE CASCADE,
					"deviceKey" text NOT NULL,
					"name" text NOT NULL,
					"type" text NOT NULL DEFAULT 'web',
					"platform" text,
					"appVersion" text,
					"createdAt" text NOT NULL,
					"lastSeenAt" text NOT NULL
				)
			`);
		}

		sqlite.exec(
			`CREATE UNIQUE INDEX IF NOT EXISTS "idx_devices_user_device" ON "devices" ("userId", "deviceKey")`
		);
		sqlite.exec(`CREATE INDEX IF NOT EXISTS "idx_devices_user" ON "devices" ("userId")`);

		if (tableExists(sqlite, 'session') && !columnExists(sqlite, 'session', 'deviceId')) {
			sqlite.exec('ALTER TABLE "session" ADD COLUMN "deviceId" text');
		}
	}
};
