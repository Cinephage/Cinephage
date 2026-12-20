import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { CURRENT_SCHEMA_VERSION } from '../schema-sync.js';
import { MIGRATIONS } from './index.js';

const databases: Database.Database[] = [];

afterEach(() => databases.splice(0).forEach((sqlite) => sqlite.close()));

describe('migration 215: media segments', () => {
	it('is registered in schema versioning', () => {
		expect(MIGRATIONS.find(({ version }) => version === 215)?.name).toBe('media_segments');
		expect(CURRENT_SCHEMA_VERSION).toBeGreaterThanOrEqual(215);
	});

	it('creates media_segments and its index idempotently', () => {
		const sqlite = new Database(':memory:');
		databases.push(sqlite);
		const migration = MIGRATIONS.find(({ version }) => version === 215)!;
		expect(() => migration.apply(sqlite)).not.toThrow();
		expect(() => migration.apply(sqlite)).not.toThrow();

		const table = sqlite
			.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'media_segments'")
			.get() as { name: string } | undefined;
		expect(table?.name).toBe('media_segments');
		const index = sqlite
			.prepare(
				"SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_media_segments_file'"
			)
			.get() as { name: string } | undefined;
		expect(index?.name).toBe('idx_media_segments_file');

		sqlite
			.prepare(
				`INSERT INTO media_segments
					(id, kind, file_id, type, start_sec, end_sec, source, created_at, updated_at)
				 VALUES ('s1', 'episode', 'ef1', 'intro', 45, 105, 'chapters',
					'2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`
			)
			.run();
		expect(sqlite.prepare("SELECT end_sec FROM media_segments WHERE id = 's1'").pluck().get()).toBe(
			105
		);
	});
});
