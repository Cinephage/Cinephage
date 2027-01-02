import Database from 'better-sqlite3';
import { expect, it } from 'vitest';
import { migration_v250 } from './250-download-queue-seed-time-goal.js';

it('adds the seed time goal, keeps the rows without one and can run twice', () => {
	const sqlite = new Database(':memory:');
	sqlite.exec(`
		CREATE TABLE download_queue (id text PRIMARY KEY, title text NOT NULL);
		INSERT INTO download_queue VALUES ('q1', 'Old download');
	`);

	migration_v250.apply(sqlite);
	migration_v250.apply(sqlite);

	expect(sqlite.prepare('SELECT * FROM download_queue').all()).toEqual([
		{ id: 'q1', title: 'Old download', seed_time_goal: null }
	]);
});

it('does nothing on a database without the table', () => {
	const sqlite = new Database(':memory:');
	expect(() => migration_v250.apply(sqlite)).not.toThrow();
});
