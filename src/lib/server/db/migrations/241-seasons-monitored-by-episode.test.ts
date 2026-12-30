import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { migration_v241 } from './241-seasons-monitored-by-episode.js';

describe('migration v241', () => {
	it('adds the column, leaves existing seasons unmarked and can run twice', () => {
		const sqlite = new Database(':memory:');
		sqlite.exec(`
			CREATE TABLE seasons (id text PRIMARY KEY, monitored integer);
			INSERT INTO seasons VALUES ('s1', 1);
		`);

		migration_v241.apply(sqlite);
		migration_v241.apply(sqlite);

		expect(sqlite.prepare('SELECT * FROM seasons').all()).toEqual([
			{ id: 's1', monitored: 1, monitored_by_episode: 0 }
		]);
		sqlite.close();
	});
});
