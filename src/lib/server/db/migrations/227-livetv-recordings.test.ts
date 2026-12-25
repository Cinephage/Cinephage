import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { MIGRATIONS } from './index.js';

const databases: Database.Database[] = [];

afterEach(() => databases.splice(0).forEach((sqlite) => sqlite.close()));

describe('migration 227: Live TV recordings', () => {
	it('keeps what was recorded when its channel or its rule goes', () => {
		const sqlite = new Database(':memory:');
		databases.push(sqlite);
		sqlite.pragma('foreign_keys = ON');
		sqlite.exec(`
			CREATE TABLE "channel_lineup_items" ("id" text PRIMARY KEY NOT NULL);
			INSERT INTO "channel_lineup_items" VALUES ('item');
		`);
		const migration = MIGRATIONS.find(({ version }) => version === 227)!;

		migration.apply(sqlite);
		expect(() => migration.apply(sqlite)).not.toThrow();

		sqlite.exec(`
			INSERT INTO "livetv_recording_rules" VALUES ('rule', 'item', 'Show', '2026-12-24');
			INSERT INTO "livetv_recordings"
				("id", "lineup_item_id", "rule_id", "channel_name", "title", "start_time", "end_time", "created_at")
			VALUES ('r1', 'item', 'rule', 'One', 'Show', '2026-12-24T20:00', '2026-12-24T21:00', '2026-12-24');
			DELETE FROM "channel_lineup_items";
		`);
		expect(sqlite.prepare('SELECT count(*) FROM livetv_recording_rules').pluck().get()).toBe(0);
		expect(
			sqlite.prepare('SELECT lineup_item_id, rule_id, status FROM livetv_recordings').get()
		).toEqual({ lineup_item_id: null, rule_id: null, status: 'scheduled' });
	});
});
