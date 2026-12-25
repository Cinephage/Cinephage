import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { MIGRATIONS } from './index.js';

const databases: Database.Database[] = [];

afterEach(() => databases.splice(0).forEach((sqlite) => sqlite.close()));

describe('migration 228: request quality limits', () => {
	it('leaves existing users, requests and titles without a limit', () => {
		const sqlite = new Database(':memory:');
		databases.push(sqlite);
		const titles = ['requests', 'movies', 'series'];
		for (const table of titles) {
			sqlite.exec(`CREATE TABLE "${table}" ("id" text PRIMARY KEY NOT NULL)`);
			sqlite.exec(`INSERT INTO "${table}" VALUES ('x')`);
		}
		sqlite.exec(`
			CREATE TABLE "user_request_settings" ("user_id" text PRIMARY KEY NOT NULL);
			INSERT INTO "user_request_settings" VALUES ('u');
		`);
		const migration = MIGRATIONS.find(({ version }) => version === 228)!;

		migration.apply(sqlite);
		expect(() => migration.apply(sqlite)).not.toThrow();

		for (const table of titles) {
			expect(sqlite.prepare(`SELECT * FROM "${table}"`).all()).toEqual([
				{ id: 'x', max_resolution: null }
			]);
		}
		expect(sqlite.prepare('SELECT * FROM user_request_settings').all()).toEqual([
			{
				user_id: 'u',
				selectable_scoring_profile_ids: null,
				selectable_resolutions: null,
				max_resolution: null
			}
		]);
	});
});
