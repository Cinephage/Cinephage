import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { MIGRATIONS } from './index.js';

const databases: Database.Database[] = [];

afterEach(() => databases.splice(0).forEach((sqlite) => sqlite.close()));

describe('migration 225: desired resolution', () => {
	it('leaves existing requests and shows without a limit', () => {
		const sqlite = new Database(':memory:');
		databases.push(sqlite);
		sqlite.exec(`
			CREATE TABLE "requests" ("id" text PRIMARY KEY NOT NULL);
			CREATE TABLE "series" ("id" text PRIMARY KEY NOT NULL);
			INSERT INTO "requests" VALUES ('r');
			INSERT INTO "series" VALUES ('s');
		`);
		const migration = MIGRATIONS.find(({ version }) => version === 225)!;

		migration.apply(sqlite);
		expect(() => migration.apply(sqlite)).not.toThrow();

		expect(sqlite.prepare('SELECT * FROM requests').all()).toEqual([
			{ id: 'r', desired_resolution: null }
		]);
		expect(sqlite.prepare('SELECT * FROM series').all()).toEqual([
			{ id: 's', desired_resolution: null }
		]);
	});
});
