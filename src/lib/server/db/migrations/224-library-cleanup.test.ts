import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { MIGRATIONS } from './index.js';

const databases: Database.Database[] = [];

afterEach(() => databases.splice(0).forEach((sqlite) => sqlite.close()));

describe('migration 224: library cleanup', () => {
	it('creates the tables without any rule, and a new rule is off', () => {
		const sqlite = new Database(':memory:');
		databases.push(sqlite);
		sqlite.exec('CREATE TABLE "libraries" ("id" text PRIMARY KEY NOT NULL)');
		const migration = MIGRATIONS.find(({ version }) => version === 224)!;

		migration.apply(sqlite);
		expect(() => migration.apply(sqlite)).not.toThrow();
		expect(sqlite.prepare('SELECT count(*) FROM cleanup_rules').pluck().get()).toBe(0);

		sqlite.exec(`
			INSERT INTO "cleanup_rules" ("id", "name", "scope", "condition", "days", "created_at")
			VALUES ('r1', 'Watched movies', 'movie', 'watched', 30, '2026-12-24')
		`);
		expect(sqlite.prepare('SELECT enabled, action, grace_days FROM cleanup_rules').get()).toEqual({
			enabled: 0,
			action: 'files',
			grace_days: 7
		});
	});
});
