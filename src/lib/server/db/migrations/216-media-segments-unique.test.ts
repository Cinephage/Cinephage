import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { CURRENT_SCHEMA_VERSION } from '../schema-sync.js';
import { MIGRATIONS } from './index.js';

const databases: Database.Database[] = [];

afterEach(() => databases.splice(0).forEach((sqlite) => sqlite.close()));

function insertSegment(sqlite: Database.Database, id: string): void {
	sqlite
		.prepare(
			`INSERT INTO media_segments
				(id, kind, file_id, type, start_sec, end_sec, source, created_at, updated_at)
			 VALUES (?, 'episode', 'ef1', 'intro', 45, 105, 'chapters',
				'2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`
		)
		.run(id);
}

describe('migration 216: unique media segments', () => {
	it('is registered in schema versioning', () => {
		expect(MIGRATIONS.find(({ version }) => version === 216)?.name).toBe('media_segments_unique');
		expect(CURRENT_SCHEMA_VERSION).toBeGreaterThanOrEqual(216);
	});

	it('dedupes existing ranges and rejects a second identical range', () => {
		const sqlite = new Database(':memory:');
		databases.push(sqlite);
		const migration215 = MIGRATIONS.find(({ version }) => version === 215)!;
		const migration216 = MIGRATIONS.find(({ version }) => version === 216)!;
		migration215.apply(sqlite);
		insertSegment(sqlite, 's1');
		insertSegment(sqlite, 's2');

		expect(() => migration216.apply(sqlite)).not.toThrow();
		expect(() => migration216.apply(sqlite)).not.toThrow();

		expect(sqlite.prepare('SELECT count(*) FROM media_segments').pluck().get()).toBe(1);
		const index = sqlite
			.prepare(
				"SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_media_segments_unique'"
			)
			.get() as { name: string } | undefined;
		expect(index?.name).toBe('idx_media_segments_unique');
		expect(() => insertSegment(sqlite, 's3')).toThrow(/UNIQUE constraint failed/);
	});
});
