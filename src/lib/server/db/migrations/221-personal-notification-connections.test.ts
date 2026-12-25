import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { MIGRATIONS } from './index.js';

const databases: Database.Database[] = [];

afterEach(() => databases.splice(0).forEach((sqlite) => sqlite.close()));

describe('migration 221: personal notification connections', () => {
	it('keeps existing connections instance-wide and removes a personal one with its user', () => {
		const sqlite = new Database(':memory:');
		databases.push(sqlite);
		sqlite.pragma('foreign_keys = ON');
		sqlite.exec(`
			CREATE TABLE "user" ("id" text PRIMARY KEY NOT NULL);
			CREATE TABLE "notification_connections" ("id" text PRIMARY KEY NOT NULL);
			INSERT INTO "user" VALUES ('viewer');
			INSERT INTO "notification_connections" VALUES ('instance');
		`);
		const migration = MIGRATIONS.find(({ version }) => version === 221)!;

		migration.apply(sqlite);
		expect(() => migration.apply(sqlite)).not.toThrow();

		sqlite.exec(`
			INSERT INTO "notification_connections" VALUES ('personal', 'viewer');
			DELETE FROM "user";
		`);
		expect(sqlite.prepare('SELECT id, user_id FROM notification_connections').all()).toEqual([
			{ id: 'instance', user_id: null }
		]);
	});
});
