/** Creates the library cleanup rules, what they are about to delete, and the titles kept from them. */

import type { MigrationDefinition } from '../migration-helpers.js';

export const migration_v224: MigrationDefinition = {
	version: 224,
	name: 'library_cleanup',
	apply: (sqlite) => {
		sqlite
			.prepare(
				`CREATE TABLE IF NOT EXISTS "cleanup_rules" (
					"id" text PRIMARY KEY NOT NULL,
					"name" text NOT NULL,
					"enabled" integer NOT NULL DEFAULT 0,
					"scope" text NOT NULL,
					"condition" text NOT NULL,
					"days" integer NOT NULL,
					"grace_days" integer NOT NULL DEFAULT 7,
					"action" text NOT NULL DEFAULT 'files',
					"library_id" text REFERENCES "libraries"("id") ON DELETE CASCADE,
					"created_at" text NOT NULL
				)`
			)
			.run();
		sqlite
			.prepare(
				`CREATE TABLE IF NOT EXISTS "cleanup_items" (
					"id" text PRIMARY KEY NOT NULL,
					"rule_id" text REFERENCES "cleanup_rules"("id") ON DELETE SET NULL,
					"kind" text NOT NULL,
					"target_id" text NOT NULL,
					"media_id" text NOT NULL,
					"title" text NOT NULL,
					"size" integer NOT NULL DEFAULT 0,
					"due_at" text NOT NULL,
					"deleted_at" text,
					"created_at" text NOT NULL
				)`
			)
			.run();
		sqlite
			.prepare(
				'CREATE INDEX IF NOT EXISTS "idx_cleanup_items_target" ON "cleanup_items" ("kind", "target_id")'
			)
			.run();
		sqlite
			.prepare(
				`CREATE TABLE IF NOT EXISTS "cleanup_keeps" (
					"kind" text NOT NULL,
					"media_id" text NOT NULL,
					"created_at" text NOT NULL,
					PRIMARY KEY ("kind", "media_id")
				)`
			)
			.run();
	}
};
