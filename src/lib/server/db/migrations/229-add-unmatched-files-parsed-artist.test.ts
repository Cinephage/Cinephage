import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { CURRENT_SCHEMA_VERSION } from '../schema-sync.js';
import { MIGRATION_COLUMN_MAP, columnExists } from '../migration-helpers.js';
import { MIGRATIONS } from './index.js';

const databases: Database.Database[] = [];

afterEach(() => databases.splice(0).forEach((sqlite) => sqlite.close()));

describe('migration 229: unmatched_files parsed_artist', () => {
	it('is registered in schema and drift metadata', () => {
		expect(MIGRATIONS.find(({ version }) => version === 229)?.name).toMatch(/parsed_artist/i);
		expect(CURRENT_SCHEMA_VERSION).toBeGreaterThanOrEqual(229);
		expect(MIGRATION_COLUMN_MAP[229]).toEqual([
			{ table: 'unmatched_files', column: 'parsed_artist' }
		]);
	});

	it('adds a nullable column idempotently without disturbing existing rows', () => {
		const sqlite = new Database(':memory:');
		databases.push(sqlite);
		sqlite.exec(`
			CREATE TABLE unmatched_files (
				id text PRIMARY KEY NOT NULL,
				path text NOT NULL,
				media_type text NOT NULL
			)
		`);
		sqlite
			.prepare(`INSERT INTO unmatched_files (id, path, media_type) VALUES ('f1', '/a', 'movie')`)
			.run();

		const migration = MIGRATIONS.find(({ version }) => version === 229)!;
		expect(() => migration.apply(sqlite)).not.toThrow();
		expect(() => migration.apply(sqlite)).not.toThrow();
		expect(columnExists(sqlite, 'unmatched_files', 'parsed_artist')).toBe(true);
		expect(
			sqlite.prepare(`SELECT parsed_artist FROM unmatched_files WHERE id = 'f1'`).pluck().get()
		).toBeNull();
	});

	it('skips databases without an unmatched_files table', () => {
		const sqlite = new Database(':memory:');
		databases.push(sqlite);
		const migration = MIGRATIONS.find(({ version }) => version === 229)!;
		expect(() => migration.apply(sqlite)).not.toThrow();
	});
});
