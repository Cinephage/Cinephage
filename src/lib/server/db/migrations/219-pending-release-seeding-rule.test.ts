import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { CURRENT_SCHEMA_VERSION } from '../schema-sync.js';
import { MIGRATION_COLUMN_MAP } from '../migration-helpers.js';
import { migration_v219 } from './219-pending-release-seeding-rule.js';
import { MIGRATIONS } from './index.js';

const databases: Database.Database[] = [];

afterEach(() => databases.splice(0).forEach((sqlite) => sqlite.close()));

describe('migration: seeding rule of pending releases', () => {
	it('is registered in schema and drift metadata', () => {
		expect(MIGRATIONS).toContain(migration_v219);
		expect(CURRENT_SCHEMA_VERSION).toBeGreaterThanOrEqual(migration_v219.version);
		expect(MIGRATION_COLUMN_MAP[migration_v219.version]).toEqual([
			{ table: 'pending_releases', column: 'minimum_ratio' },
			{ table: 'pending_releases', column: 'minimum_seed_time' }
		]);
	});

	it('adds the columns idempotently, empty for releases that wait already', () => {
		const sqlite = new Database(':memory:');
		databases.push(sqlite);
		sqlite.exec(`CREATE TABLE pending_releases (id text PRIMARY KEY NOT NULL)`);
		sqlite.prepare(`INSERT INTO pending_releases (id) VALUES ('waiting')`).run();

		migration_v219.apply(sqlite);
		expect(() => migration_v219.apply(sqlite)).not.toThrow();
		expect(
			sqlite.prepare(`SELECT minimum_ratio, minimum_seed_time FROM pending_releases`).get()
		).toEqual({ minimum_ratio: null, minimum_seed_time: null });
	});
});
