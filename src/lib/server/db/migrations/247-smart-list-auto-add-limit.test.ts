import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { migration_v247 } from './247-smart-list-auto-add-limit.js';

describe('migration v247', () => {
	it('adds the auto-add cap with a default of 10, keeps rows and can run twice', () => {
		const sqlite = new Database(':memory:');
		sqlite.exec(`
			CREATE TABLE smart_lists (id text PRIMARY KEY, name text NOT NULL);
			INSERT INTO smart_lists VALUES ('l1', 'Existing list');
		`);

		migration_v247.apply(sqlite);
		migration_v247.apply(sqlite);

		const columns = sqlite.prepare('PRAGMA table_info(smart_lists)').all() as Array<{
			name: string;
		}>;
		expect(columns.map((row) => row.name)).toEqual(['id', 'name', 'auto_add_limit']);
		expect(sqlite.prepare('SELECT * FROM smart_lists').all()).toEqual([
			{ id: 'l1', name: 'Existing list', auto_add_limit: 10 }
		]);
	});
});
