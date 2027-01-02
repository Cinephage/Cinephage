import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { migration_v246 } from './246-smart-list-listening.js';

describe('migration v246', () => {
	it('adds the list owner and song columns, keeps rows and can run twice', () => {
		const sqlite = new Database(':memory:');
		sqlite.exec(`
			CREATE TABLE smart_lists (id text PRIMARY KEY, name text NOT NULL);
			CREATE TABLE smart_list_items (
				id text PRIMARY KEY,
				smart_list_id text NOT NULL,
				mbid text,
				title text NOT NULL,
				position integer NOT NULL
			);
			INSERT INTO smart_lists VALUES ('l1', 'Existing list');
			INSERT INTO smart_list_items VALUES ('i1', 'l1', 'rg-1', 'Discovery', 0);
		`);

		migration_v246.apply(sqlite);
		migration_v246.apply(sqlite);

		const listColumns = sqlite.prepare('PRAGMA table_info(smart_lists)').all() as Array<{
			name: string;
		}>;
		expect(listColumns.map((row) => row.name)).toEqual(['id', 'name', 'user_id']);
		const itemColumns = sqlite.prepare('PRAGMA table_info(smart_list_items)').all() as Array<{
			name: string;
		}>;
		expect(itemColumns.map((row) => row.name)).toEqual([
			'id',
			'smart_list_id',
			'mbid',
			'title',
			'position',
			'music_item_kind',
			'release_group_mbid'
		]);

		expect(sqlite.prepare('SELECT * FROM smart_lists').all()).toEqual([
			{ id: 'l1', name: 'Existing list', user_id: null }
		]);
		expect(sqlite.prepare('SELECT * FROM smart_list_items').all()).toEqual([
			{
				id: 'i1',
				smart_list_id: 'l1',
				mbid: 'rg-1',
				title: 'Discovery',
				position: 0,
				music_item_kind: null,
				release_group_mbid: null
			}
		]);

		const indexes = sqlite
			.prepare(
				"SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'smart_lists' AND name NOT LIKE 'sqlite_autoindex_%'"
			)
			.all() as Array<{ name: string }>;
		expect(indexes.map((row) => row.name)).toEqual(['idx_smart_lists_user']);
		sqlite.close();
	});
});
