import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { migration_v236 } from './236-grab-reason.js';

describe('migration v236', () => {
	it('fills in reasons only where the link is exact, and can run twice', () => {
		const sqlite = new Database(':memory:');
		sqlite.exec(`
			CREATE TABLE download_queue (id text PRIMARY KEY, download_id text, added_at text, is_upgrade integer);
			CREATE TABLE download_history (id text PRIMARY KEY, download_id text, grabbed_at text);
			CREATE TABLE pending_releases (id text PRIMARY KEY);
			CREATE TABLE monitoring_history (
				id text PRIMARY KEY, queue_item_id text, task_type text, status text, executed_at text
			);
			INSERT INTO download_queue VALUES
				('q1', 'hash1', '2026-01-01', 1),
				('q2', 'hash2', '2026-01-02', 0),
				('q3', 'hash3', '2026-01-03', 0);
			INSERT INTO monitoring_history VALUES
				('m1', 'q1', 'cutoffUnmet', 'grabbed', '2026-01-01'),
				('m2', 'q2', 'new_episode', 'grabbed', '2026-01-02'),
				('m3', 'q3', 'missingSubtitles', 'grabbed', '2026-01-03');
			INSERT INTO download_history VALUES
				('h1', 'hash1', '2026-01-01'),
				('h2-regrab', 'hash2', '2025-12-01'),
				('h3', 'hash3', '2026-01-03');
		`);

		migration_v236.apply(sqlite);
		migration_v236.apply(sqlite);

		expect(sqlite.prepare('SELECT id, grab_reason FROM download_queue ORDER BY id').all()).toEqual([
			{ id: 'q1', grab_reason: 'cutoff_unmet' },
			{ id: 'q2', grab_reason: 'new_episode' },
			{ id: 'q3', grab_reason: null }
		]);
		expect(
			sqlite.prepare('SELECT id, grab_reason, is_upgrade FROM download_history ORDER BY id').all()
		).toEqual([
			{ id: 'h1', grab_reason: 'cutoff_unmet', is_upgrade: 1 },
			{ id: 'h2-regrab', grab_reason: null, is_upgrade: 0 },
			{ id: 'h3', grab_reason: null, is_upgrade: 0 }
		]);
		sqlite.close();
	});
});
