import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { CURRENT_SCHEMA_VERSION } from '../schema-sync.js';
import { MIGRATION_COLUMN_MAP, columnExists } from '../migration-helpers.js';
import { MIGRATIONS } from './index.js';

const databases: Database.Database[] = [];

afterEach(() => databases.splice(0).forEach((sqlite) => sqlite.close()));

describe('migration 212: requests scoring profile', () => {
	it('is registered in schema and drift metadata', () => {
		expect(MIGRATIONS.find(({ version }) => version === 212)?.name).toMatch(/scoring_profile/i);
		expect(CURRENT_SCHEMA_VERSION).toBeGreaterThanOrEqual(212);
		expect(MIGRATION_COLUMN_MAP[212]).toEqual([
			{ table: 'requests', column: 'scoring_profile_id' }
		]);
	});

	it('adds a nullable column idempotently and leaves existing requests on the default', () => {
		const sqlite = new Database(':memory:');
		databases.push(sqlite);
		sqlite.exec(`
			CREATE TABLE requests (
				id text PRIMARY KEY NOT NULL,
				media_type text NOT NULL
			)
		`);
		sqlite.prepare(`INSERT INTO requests (id, media_type) VALUES ('r1', 'movie')`).run();

		const migration = MIGRATIONS.find(({ version }) => version === 212)!;
		expect(() => migration.apply(sqlite)).not.toThrow();
		expect(() => migration.apply(sqlite)).not.toThrow();
		expect(columnExists(sqlite, 'requests', 'scoring_profile_id')).toBe(true);
		expect(
			sqlite.prepare(`SELECT scoring_profile_id FROM requests WHERE id = 'r1'`).pluck().get()
		).toBeNull();
	});

	it('skips databases without a requests table', () => {
		const sqlite = new Database(':memory:');
		databases.push(sqlite);
		const migration = MIGRATIONS.find(({ version }) => version === 212)!;
		expect(() => migration.apply(sqlite)).not.toThrow();
	});
});
