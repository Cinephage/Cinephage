import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { CURRENT_SCHEMA_VERSION } from '../schema-sync.js';
import { MIGRATIONS } from './index.js';

const databases: Database.Database[] = [];

afterEach(() => databases.splice(0).forEach((sqlite) => sqlite.close()));

describe('migration 214: playback progress', () => {
	it('is registered in schema versioning', () => {
		expect(MIGRATIONS.find(({ version }) => version === 214)?.name).toBe('playback_progress');
		expect(CURRENT_SCHEMA_VERSION).toBeGreaterThanOrEqual(214);
	});

	it('creates playback_progress and its index idempotently', () => {
		const sqlite = new Database(':memory:');
		databases.push(sqlite);
		sqlite.exec(
			`CREATE TABLE "user" ("id" text PRIMARY KEY NOT NULL);
			 INSERT INTO "user" (id) VALUES ('u1');`
		);
		const migration = MIGRATIONS.find(({ version }) => version === 214)!;
		expect(() => migration.apply(sqlite)).not.toThrow();
		expect(() => migration.apply(sqlite)).not.toThrow();

		const table = sqlite
			.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'playback_progress'")
			.get() as { name: string } | undefined;
		expect(table?.name).toBe('playback_progress');
		const index = sqlite
			.prepare(
				"SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_playback_progress_user_updated'"
			)
			.get() as { name: string } | undefined;
		expect(index?.name).toBe('idx_playback_progress_user_updated');

		sqlite
			.prepare(
				`INSERT INTO playback_progress
					(user_id, kind, file_id, position_ms, duration_ms, completed, updated_at, created_at)
				 VALUES ('u1', 'movie', 'mf1', 120000, 3600000, 0, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`
			)
			.run();
		expect(
			sqlite
				.prepare(
					"SELECT position_ms FROM playback_progress WHERE user_id = 'u1' AND file_id = 'mf1'"
				)
				.pluck()
				.get()
		).toBe(120000);
	});
});
