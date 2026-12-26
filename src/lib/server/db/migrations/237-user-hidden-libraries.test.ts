import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { MIGRATIONS } from './index.js';

const databases: Database.Database[] = [];

afterEach(() => databases.splice(0).forEach((sqlite) => sqlite.close()));

describe('migration 237: user hidden libraries', () => {
	it('hides nothing, and forgets a library or an account that is deleted', () => {
		const sqlite = new Database(':memory:');
		databases.push(sqlite);
		sqlite.pragma('foreign_keys = ON');
		sqlite.exec(`
			CREATE TABLE "user" ("id" text PRIMARY KEY NOT NULL);
			CREATE TABLE "libraries" ("id" text PRIMARY KEY NOT NULL);
			INSERT INTO "user" VALUES ('u1'), ('u2');
			INSERT INTO "libraries" VALUES ('l1'), ('l2');
		`);
		const migration = MIGRATIONS.find(({ version }) => version === 237)!;

		migration.apply(sqlite);
		expect(() => migration.apply(sqlite)).not.toThrow();
		const rows = () =>
			sqlite.prepare('SELECT user_id, library_id FROM user_hidden_libraries').all();
		expect(rows()).toEqual([]);

		sqlite.exec(
			`INSERT INTO user_hidden_libraries VALUES ('u1', 'l1'), ('u1', 'l2'), ('u2', 'l2')`
		);
		sqlite.exec(`DELETE FROM libraries WHERE id = 'l1'; DELETE FROM "user" WHERE id = 'u2'`);
		expect(rows()).toEqual([{ user_id: 'u1', library_id: 'l2' }]);
	});
});
