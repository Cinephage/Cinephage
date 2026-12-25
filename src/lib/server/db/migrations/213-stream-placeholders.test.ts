import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { CURRENT_SCHEMA_VERSION } from '../schema-sync.js';
import { MIGRATION_COLUMN_MAP, columnExists } from '../migration-helpers.js';
import { MIGRATIONS } from './index.js';

const databases: Database.Database[] = [];

afterEach(() => databases.splice(0).forEach((sqlite) => sqlite.close()));

describe('migration 213: stream placeholders', () => {
	it('is registered in schema and drift metadata', () => {
		expect(MIGRATIONS.find(({ version }) => version === 213)?.name).toMatch(/placeholder/i);
		expect(CURRENT_SCHEMA_VERSION).toBeGreaterThanOrEqual(213);
		expect(MIGRATION_COLUMN_MAP[213]).toEqual([
			{ table: 'movie_files', column: 'is_placeholder' },
			{ table: 'episode_files', column: 'is_placeholder' },
			{ table: 'requests', column: 'stream_now' }
		]);
	});

	it('adds columns idempotently and defaults existing rows to 0', () => {
		const sqlite = new Database(':memory:');
		databases.push(sqlite);
		sqlite.exec(`
			CREATE TABLE movie_files (id text PRIMARY KEY NOT NULL, movie_id text NOT NULL);
			CREATE TABLE episode_files (id text PRIMARY KEY NOT NULL, series_id text NOT NULL);
			CREATE TABLE requests (id text PRIMARY KEY NOT NULL, media_type text NOT NULL);
			INSERT INTO movie_files (id, movie_id) VALUES ('mf1', 'm1');
			INSERT INTO episode_files (id, series_id) VALUES ('ef1', 's1');
			INSERT INTO requests (id, media_type) VALUES ('r1', 'movie');
		`);

		const migration = MIGRATIONS.find(({ version }) => version === 213)!;
		expect(() => migration.apply(sqlite)).not.toThrow();
		expect(() => migration.apply(sqlite)).not.toThrow();
		expect(columnExists(sqlite, 'movie_files', 'is_placeholder')).toBe(true);
		expect(columnExists(sqlite, 'episode_files', 'is_placeholder')).toBe(true);
		expect(columnExists(sqlite, 'requests', 'stream_now')).toBe(true);
		expect(
			sqlite.prepare(`SELECT is_placeholder FROM movie_files WHERE id = 'mf1'`).pluck().get()
		).toBe(0);
		expect(
			sqlite.prepare(`SELECT is_placeholder FROM episode_files WHERE id = 'ef1'`).pluck().get()
		).toBe(0);
		expect(sqlite.prepare(`SELECT stream_now FROM requests WHERE id = 'r1'`).pluck().get()).toBe(0);
	});

	it('skips databases without the tables', () => {
		const sqlite = new Database(':memory:');
		databases.push(sqlite);
		const migration = MIGRATIONS.find(({ version }) => version === 213)!;
		expect(() => migration.apply(sqlite)).not.toThrow();
	});
});
