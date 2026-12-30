import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { migration_v243 } from './243-indexer-daily-limits.js';

describe('migration v243', () => {
	it('adds the columns, leaves existing indexers without a limit and can run twice', () => {
		const sqlite = new Database(':memory:');
		sqlite.exec(`
			CREATE TABLE indexers (id text PRIMARY KEY);
			CREATE TABLE indexer_status (indexer_id text PRIMARY KEY);
			INSERT INTO indexers VALUES ('i1');
			INSERT INTO indexer_status VALUES ('i1');
		`);

		migration_v243.apply(sqlite);
		migration_v243.apply(sqlite);

		expect(sqlite.prepare('SELECT * FROM indexers').all()).toEqual([
			{ id: 'i1', daily_request_limit: null, daily_grab_limit: null }
		]);
		expect(sqlite.prepare('SELECT * FROM indexer_status').all()).toEqual([
			{ indexer_id: 'i1', usage_day: null, requests_today: 0, grabs_today: 0 }
		]);
		sqlite.close();
	});
});
