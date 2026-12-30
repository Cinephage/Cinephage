import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { migration_v244 } from './244-indexer-release-feed.js';

describe('migration v244', () => {
	it('keeps the feed as it was for existing indexers and can run twice', () => {
		const sqlite = new Database(':memory:');
		sqlite.exec(`
			CREATE TABLE indexers (id text PRIMARY KEY, definition_id text NOT NULL);
			INSERT INTO indexers VALUES ('i1', 'newznab'), ('i2', 'usenet-crawler');
		`);
		const switches = () =>
			sqlite.prepare('SELECT id, enable_release_feed AS feed FROM indexers ORDER BY id').all();

		migration_v244.apply(sqlite);

		expect(switches()).toEqual([
			{ id: 'i1', feed: 1 },
			{ id: 'i2', feed: 0 }
		]);

		sqlite.exec(`UPDATE indexers SET enable_release_feed = 1 WHERE id = 'i2'`);
		migration_v244.apply(sqlite);

		expect(switches()).toEqual([
			{ id: 'i1', feed: 1 },
			{ id: 'i2', feed: 1 }
		]);
		sqlite.close();
	});
});
