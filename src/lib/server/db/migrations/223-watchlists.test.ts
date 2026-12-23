import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { MIGRATIONS } from './index.js';

const databases: Database.Database[] = [];

afterEach(() => databases.splice(0).forEach((sqlite) => sqlite.close()));

describe('migration 223: watchlists', () => {
	it('creates the tables, and a watchlist goes with its user', () => {
		const sqlite = new Database(':memory:');
		databases.push(sqlite);
		sqlite.pragma('foreign_keys = ON');
		sqlite.exec(`
			CREATE TABLE "user" ("id" text PRIMARY KEY NOT NULL);
			INSERT INTO "user" VALUES ('viewer');
		`);
		const migration = MIGRATIONS.find(({ version }) => version === 223)!;

		migration.apply(sqlite);
		expect(() => migration.apply(sqlite)).not.toThrow();

		sqlite.exec(`
			INSERT INTO "watchlist_accounts" ("id", "user_id", "provider", "access_token", "created_at")
			VALUES ('w1', 'viewer', 'plex', 'sealed', '2026-12-24');
			INSERT INTO "watchlist_items" VALUES ('w1', 'abc', 'Arrival', 'existing', '2026-12-24');
		`);
		sqlite.exec(`DELETE FROM "user"`);
		expect(sqlite.prepare('SELECT count(*) FROM watchlist_items').pluck().get()).toBe(0);
	});
});
