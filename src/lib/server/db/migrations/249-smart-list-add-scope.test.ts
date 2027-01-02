import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { migration_v249 } from './249-smart-list-add-scope.js';

describe('migration v249', () => {
	function freshDb() {
		const sqlite = new Database(':memory:');
		sqlite.exec(`
			CREATE TABLE smart_lists (
				id text PRIMARY KEY,
				name text NOT NULL,
				media_type text NOT NULL,
				external_source_config text
			);
			CREATE TABLE smart_list_refresh_history (
				id text PRIMARY KEY,
				smart_list_id text NOT NULL,
				items_auto_added integer DEFAULT 0
			);
			INSERT INTO smart_lists VALUES
				('music-album', 'Album scope list', 'music', '{"url":"https://open.spotify.com/playlist/x","autoAddScope":"album","trackLimit":50}'),
				('music-plain', 'No scope list', 'music', '{"url":"https://open.spotify.com/playlist/y"}'),
				('movies', 'Movie list', 'movie', '{"autoAddScope":"album"}');
			INSERT INTO smart_list_refresh_history VALUES ('h1', 'music-plain', 3);
		`);
		return sqlite;
	}

	it('adds the scope and auto-add breakdown columns, keeps rows and can run twice', () => {
		const sqlite = freshDb();
		migration_v249.apply(sqlite);
		migration_v249.apply(sqlite);

		const scopeColumns = sqlite.prepare('PRAGMA table_info(smart_lists)').all() as Array<{
			name: string;
		}>;
		expect(scopeColumns.map((row) => row.name)).toContain('add_scope');
		const historyColumns = sqlite
			.prepare('PRAGMA table_info(smart_list_refresh_history)')
			.all() as Array<{ name: string; dflt_value: string | null }>;
		expect(historyColumns.map((row) => row.name)).toEqual([
			'id',
			'smart_list_id',
			'items_auto_added',
			'albums_auto_added',
			'tracks_auto_added'
		]);
		expect(sqlite.prepare('SELECT * FROM smart_list_refresh_history').all()).toEqual([
			{
				id: 'h1',
				smart_list_id: 'music-plain',
				items_auto_added: 3,
				albums_auto_added: 0,
				tracks_auto_added: 0
			}
		]);
	});

	it('moves the old config scope onto the column and out of the config JSON', () => {
		const sqlite = freshDb();
		migration_v249.apply(sqlite);

		const rows = sqlite
			.prepare('SELECT id, add_scope, external_source_config FROM smart_lists ORDER BY id')
			.all() as Array<{ id: string; add_scope: string | null; external_source_config: string }>;
		const byId = Object.fromEntries(rows.map((row) => [row.id, row]));
		expect(byId['music-album'].add_scope).toBe('album');
		expect(JSON.parse(byId['music-album'].external_source_config)).toEqual({
			url: 'https://open.spotify.com/playlist/x',
			trackLimit: 50
		});
		expect(byId['music-plain'].add_scope).toBe('track');
		expect(byId['movies'].add_scope).toBeNull();
	});

	it('re-running does not reset a music list back to the default scope', () => {
		const sqlite = freshDb();
		migration_v249.apply(sqlite);
		sqlite.prepare("UPDATE smart_lists SET add_scope = 'artist' WHERE id = 'music-album'").run();
		migration_v249.apply(sqlite);
		const row = sqlite
			.prepare("SELECT add_scope FROM smart_lists WHERE id = 'music-album'")
			.get() as { add_scope: string };
		expect(row.add_scope).toBe('artist');
	});
});
