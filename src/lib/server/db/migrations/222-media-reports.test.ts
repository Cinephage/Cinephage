import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { MIGRATIONS } from './index.js';

const databases: Database.Database[] = [];

afterEach(() => databases.splice(0).forEach((sqlite) => sqlite.close()));

describe('migration 222: media reports', () => {
	it('creates the table, and a report goes with its title', () => {
		const sqlite = new Database(':memory:');
		databases.push(sqlite);
		sqlite.pragma('foreign_keys = ON');
		sqlite.exec(`
			CREATE TABLE "user" ("id" text PRIMARY KEY NOT NULL);
			CREATE TABLE "movies" ("id" text PRIMARY KEY NOT NULL);
			CREATE TABLE "series" ("id" text PRIMARY KEY NOT NULL);
			CREATE TABLE "albums" ("id" text PRIMARY KEY NOT NULL);
			INSERT INTO "user" VALUES ('viewer');
			INSERT INTO "movies" VALUES ('m1');
		`);
		const migration = MIGRATIONS.find(({ version }) => version === 222)!;

		migration.apply(sqlite);
		expect(() => migration.apply(sqlite)).not.toThrow();

		sqlite.exec(`
			INSERT INTO "media_reports" ("id", "movie_id", "kind", "reported_by", "created_at")
			VALUES ('r1', 'm1', 'audio', 'viewer', '2026-12-23');
		`);
		expect(sqlite.prepare('SELECT status FROM media_reports').pluck().get()).toBe('open');
		sqlite.exec(`DELETE FROM "movies"`);
		expect(sqlite.prepare('SELECT count(*) FROM media_reports').pluck().get()).toBe(0);
	});
});
