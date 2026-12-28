import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { migration_v240 } from './240-download-history-imported-files.js';

describe('migration v240', () => {
	it('adds the column, leaves existing rows without it and can run twice', () => {
		const sqlite = new Database(':memory:');
		sqlite.exec(`
			CREATE TABLE download_history (id text PRIMARY KEY);
			INSERT INTO download_history VALUES ('h1');
		`);

		migration_v240.apply(sqlite);
		migration_v240.apply(sqlite);

		expect(sqlite.prepare('SELECT * FROM download_history').all()).toEqual([
			{ id: 'h1', imported_files: null }
		]);
		sqlite.close();
	});
});
