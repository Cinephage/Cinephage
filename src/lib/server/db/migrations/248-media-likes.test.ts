import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { migration_v248 } from './248-media-likes.js';

describe('migration v248', () => {
	it('creates media_likes with both indexes and can run twice', () => {
		const sqlite = new Database(':memory:');
		sqlite.exec(
			'CREATE TABLE "user" (id text PRIMARY KEY NOT NULL); INSERT INTO "user" VALUES (\'u1\')'
		);

		migration_v248.apply(sqlite);
		migration_v248.apply(sqlite);

		const indexes = sqlite
			.prepare(
				"SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'media_likes' AND name LIKE 'idx_%' ORDER BY name"
			)
			.all() as Array<{ name: string }>;
		expect(indexes.map((row) => row.name)).toEqual([
			'idx_media_likes_user_kind',
			'idx_media_likes_user_media'
		]);

		sqlite.exec(
			"INSERT INTO media_likes (id, user_id, media_kind, media_id, created_at) VALUES ('k1', 'u1', 'music-track', 't1', '2026-12-31T00:00:00.000Z')"
		);
		expect(sqlite.prepare('SELECT COUNT(*) AS n FROM media_likes').get()).toEqual({ n: 1 });
	});
});
