import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { migration_v211 } from './211-episode-ordering-sources.js';

function oldDatabase() {
	const sqlite = new Database(':memory:');
	sqlite.exec(`
		CREATE TABLE "series" ("id" text PRIMARY KEY NOT NULL, "episode_group_id" text);
		CREATE TABLE "libraries" ("id" text PRIMARY KEY NOT NULL);
		INSERT INTO "series" VALUES ('plain', NULL), ('blank', ''), ('grouped', '5f3a1c2b');
		INSERT INTO "libraries" VALUES ('tv');
	`);
	return sqlite;
}

const orderings = (sqlite: Database.Database) =>
	sqlite.prepare(`SELECT "id", "episode_ordering", "tvmaze_id" FROM "series" ORDER BY "id"`).all();

describe('migration v211', () => {
	it('marks series already on a TMDB episode group as tmdb_group', () => {
		const sqlite = oldDatabase();
		migration_v211.apply(sqlite);

		expect(orderings(sqlite)).toEqual([
			{ id: 'blank', episode_ordering: 'tmdb', tvmaze_id: null },
			{ id: 'grouped', episode_ordering: 'tmdb_group', tvmaze_id: null },
			{ id: 'plain', episode_ordering: 'tmdb', tvmaze_id: null }
		]);
		expect(sqlite.prepare(`SELECT "default_episode_ordering" FROM "libraries"`).get()).toEqual({
			default_episode_ordering: 'tmdb'
		});
	});

	it('leaves orderings chosen since alone when it runs again', () => {
		const sqlite = oldDatabase();
		migration_v211.apply(sqlite);
		sqlite.exec(`UPDATE "series" SET "episode_ordering" = 'tvmaze' WHERE "id" = 'grouped'`);

		migration_v211.apply(sqlite);

		expect(orderings(sqlite)).toContainEqual({
			id: 'grouped',
			episode_ordering: 'tvmaze',
			tvmaze_id: null
		});
	});
});
