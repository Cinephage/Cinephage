import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { CURRENT_SCHEMA_VERSION } from '../schema-sync.js';
import { MIGRATION_COLUMN_MAP, columnExists } from '../migration-helpers.js';
import { MIGRATIONS } from './index.js';

const databases: Database.Database[] = [];

afterEach(() => databases.splice(0).forEach((sqlite) => sqlite.close()));

function tableExists(sqlite: Database.Database, table: string): boolean {
	return Boolean(
		sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name = ?").get(table)
	);
}

describe('migration 239: music listening layer', () => {
	it('is registered in schema and drift metadata', () => {
		expect(MIGRATIONS.find(({ version }) => version === 239)?.name).toBe('music_listening');
		expect(CURRENT_SCHEMA_VERSION).toBeGreaterThanOrEqual(239);
		expect(MIGRATION_COLUMN_MAP[239]).toEqual([
			{ table: 'track_files', column: 'integrated_lufs' },
			{ table: 'track_files', column: 'true_peak_dbfs' },
			{ table: 'track_files', column: 'loudness_range_lu' },
			{ table: 'track_files', column: 'analyzed_at' }
		]);
	});

	it('adds the loudness columns and creates the new tables idempotently', () => {
		const sqlite = new Database(':memory:');
		databases.push(sqlite);
		sqlite.exec(`CREATE TABLE track_files (id text PRIMARY KEY NOT NULL, album_id text NOT NULL)`);
		sqlite.exec(`INSERT INTO track_files (id, album_id) VALUES ('f1', 'a1')`);

		const migration = MIGRATIONS.find(({ version }) => version === 239)!;
		expect(() => migration.apply(sqlite)).not.toThrow();
		expect(() => migration.apply(sqlite)).not.toThrow();

		for (const column of [
			'integrated_lufs',
			'true_peak_dbfs',
			'loudness_range_lu',
			'analyzed_at'
		]) {
			expect(columnExists(sqlite, 'track_files', column)).toBe(true);
		}
		for (const table of [
			'music_lyrics',
			'music_play_state',
			'music_playlists',
			'music_playlist_items'
		]) {
			expect(tableExists(sqlite, table)).toBe(true);
		}
		expect(
			sqlite.prepare('SELECT integrated_lufs FROM track_files WHERE id = ?').pluck().get('f1')
		).toBeNull();
	});

	it('creates indexes for the listening tables', () => {
		const sqlite = new Database(':memory:');
		databases.push(sqlite);
		sqlite.exec(`CREATE TABLE track_files (id text PRIMARY KEY NOT NULL, album_id text NOT NULL)`);
		const migration = MIGRATIONS.find(({ version }) => version === 239)!;
		migration.apply(sqlite);
		const indexes = (
			sqlite
				.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name LIKE 'idx_music_%'")
				.all() as Array<{ name: string }>
		).map((row) => row.name);
		expect(indexes).toEqual(
			expect.arrayContaining([
				'idx_music_play_state_user_last',
				'idx_music_playlists_owner_updated',
				'idx_music_playlist_items_track'
			])
		);
	});
});
