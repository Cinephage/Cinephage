import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { MIGRATIONS } from './index.js';

const databases: Database.Database[] = [];

afterEach(() => databases.splice(0).forEach((sqlite) => sqlite.close()));

describe('migration 226: two-factor', () => {
	it('adds the table, with two-factor off for existing users', () => {
		const sqlite = new Database(':memory:');
		databases.push(sqlite);
		sqlite.pragma('foreign_keys = ON');
		sqlite.exec(`
			CREATE TABLE "user" ("id" text PRIMARY KEY NOT NULL, "email" text, "username" text);
			INSERT INTO "user" VALUES ('admin', 'a@b.c', 'admin');
		`);
		const migration = MIGRATIONS.find(({ version }) => version === 226)!;

		migration.apply(sqlite);
		expect(() => migration.apply(sqlite)).not.toThrow();

		expect(sqlite.prepare('SELECT twoFactorEnabled FROM user').get()).toEqual({
			twoFactorEnabled: 0
		});
		sqlite.exec(`
			INSERT INTO "twoFactor" ("id", "userId", "secret", "backupCodes") VALUES ('t', 'admin', 's', 'c');
			DELETE FROM "user";
		`);
		expect(sqlite.prepare('SELECT * FROM twoFactor').all()).toEqual([]);
	});
});
