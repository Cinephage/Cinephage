import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { migration_v244 } from './244-indexer-release-feed.js';

describe('migration v244', () => {
	it('adds the column, keeps existing indexers in the feed and can run twice', () => {
		const sqlite = new Database(':memory:');
		sqlite.exec(`
			CREATE TABLE indexers (id text PRIMARY KEY);
			INSERT INTO indexers VALUES ('i1');
		`);

		migration_v244.apply(sqlite);
		migration_v244.apply(sqlite);

		expect(sqlite.prepare('SELECT * FROM indexers').all()).toEqual([
			{ id: 'i1', enable_release_feed: 1 }
		]);
		sqlite.close();
	});
});
