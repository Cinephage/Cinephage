import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { CURRENT_SCHEMA_VERSION } from '../schema-sync.js';
import { MIGRATION_COLUMN_MAP } from '../migration-helpers.js';
import { MIGRATIONS } from './index.js';

const databases: Database.Database[] = [];

afterEach(() => databases.splice(0).forEach((sqlite) => sqlite.close()));

describe('migration 218: count embedded subtitles', () => {
	it('is registered in schema and drift metadata', () => {
		expect(MIGRATIONS.find(({ version }) => version === 218)).toBeDefined();
		expect(CURRENT_SCHEMA_VERSION).toBeGreaterThanOrEqual(218);
		expect(MIGRATION_COLUMN_MAP[218]).toEqual([
			{ table: 'language_settings', column: 'count_embedded_subtitles' }
		]);
	});

	it('adds the setting idempotently, off for existing instances', () => {
		const sqlite = new Database(':memory:');
		databases.push(sqlite);
		sqlite.exec(`CREATE TABLE language_settings (id text PRIMARY KEY NOT NULL)`);
		sqlite.prepare(`INSERT INTO language_settings (id) VALUES ('singleton')`).run();

		const migration = MIGRATIONS.find(({ version }) => version === 218)!;
		migration.apply(sqlite);
		expect(() => migration.apply(sqlite)).not.toThrow();
		expect(
			sqlite.prepare(`SELECT count_embedded_subtitles FROM language_settings`).pluck().get()
		).toBe(0);
	});
});
