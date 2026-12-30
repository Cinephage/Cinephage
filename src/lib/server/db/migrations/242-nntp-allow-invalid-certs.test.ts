import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { migration_v242 } from './242-nntp-allow-invalid-certs.js';

describe('migration v242', () => {
	it('adds the column, leaves existing servers verifying certificates and can run twice', () => {
		const sqlite = new Database(':memory:');
		sqlite.exec(`
			CREATE TABLE nntp_servers (id text PRIMARY KEY, host text);
			INSERT INTO nntp_servers VALUES ('s1', 'news.example');
		`);

		migration_v242.apply(sqlite);
		migration_v242.apply(sqlite);

		expect(sqlite.prepare('SELECT * FROM nntp_servers').all()).toEqual([
			{ id: 's1', host: 'news.example', allow_invalid_certs: 0 }
		]);
		sqlite.close();
	});
});
