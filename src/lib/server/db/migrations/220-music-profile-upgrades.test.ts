import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { CURRENT_SCHEMA_VERSION } from '../schema-sync.js';
import { MIGRATIONS } from './index.js';

const databases: Database.Database[] = [];

afterEach(() => databases.splice(0).forEach((sqlite) => sqlite.close()));

describe('migration 220: music profile upgrades', () => {
	it('adds the column, leaves existing profiles without upgrades and can run twice', () => {
		const sqlite = new Database(':memory:');
		databases.push(sqlite);
		sqlite.exec(`
			CREATE TABLE "scoring_profiles" ("id" text PRIMARY KEY NOT NULL);
			INSERT INTO "scoring_profiles" VALUES ('music-default');
		`);
		const migration = MIGRATIONS.find(({ version }) => version === 220)!;

		migration.apply(sqlite);
		expect(() => migration.apply(sqlite)).not.toThrow();

		expect(
			sqlite.prepare('SELECT music_upgrade_until FROM scoring_profiles').pluck().get()
		).toBeNull();
		expect(CURRENT_SCHEMA_VERSION).toBeGreaterThanOrEqual(220);
	});
});
