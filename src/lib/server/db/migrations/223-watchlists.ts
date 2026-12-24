/** Creates the external watchlists (Trakt, Plex) users follow, and what was done with their titles. */

import type { MigrationDefinition } from '../migration-helpers.js';

export const migration_v223: MigrationDefinition = {
	version: 223,
	name: 'watchlists',
	apply: (sqlite) => {
		sqlite
			.prepare(
				`CREATE TABLE IF NOT EXISTS "watchlist_accounts" (
					"id" text PRIMARY KEY NOT NULL,
					"user_id" text NOT NULL REFERENCES "user"("id") ON DELETE CASCADE,
					"provider" text NOT NULL,
					"username" text,
					"access_token" text NOT NULL,
					"refresh_token" text,
					"token_expires_at" text,
					"enabled" integer NOT NULL DEFAULT 1,
					"request_movies" integer NOT NULL DEFAULT 1,
					"request_series" integer NOT NULL DEFAULT 1,
					"last_synced_at" text,
					"last_issue" text,
					"created_at" text NOT NULL
				)`
			)
			.run();
		sqlite
			.prepare(
				'CREATE UNIQUE INDEX IF NOT EXISTS "idx_watchlist_accounts_user" ON "watchlist_accounts" ("user_id", "provider")'
			)
			.run();
		sqlite
			.prepare(
				`CREATE TABLE IF NOT EXISTS "watchlist_items" (
					"account_id" text NOT NULL REFERENCES "watchlist_accounts"("id") ON DELETE CASCADE,
					"external_key" text NOT NULL,
					"title" text NOT NULL,
					"outcome" text NOT NULL,
					"handled_at" text NOT NULL,
					PRIMARY KEY ("account_id", "external_key")
				)`
			)
			.run();
	}
};
