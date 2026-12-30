import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { migration_v245 } from './245-devices.js';

describe('migration v245', () => {
	it('creates devices, adds session.deviceId, keeps rows and can run twice', () => {
		const sqlite = new Database(':memory:');
		sqlite.exec(`
			CREATE TABLE user (id text PRIMARY KEY, email text NOT NULL);
			CREATE TABLE session (
				id text PRIMARY KEY,
				userId text NOT NULL,
				token text NOT NULL UNIQUE,
				expiresAt date NOT NULL
			);
			INSERT INTO user VALUES ('u1', 'u1@example.com');
			INSERT INTO session VALUES ('s1', 'u1', 'token-1', '2099-01-01T00:00:00.000Z');
		`);

		migration_v245.apply(sqlite);
		migration_v245.apply(sqlite);

		const sessionColumns = sqlite.prepare('PRAGMA table_info(session)').all() as Array<{
			name: string;
		}>;
		expect(sessionColumns.map((row) => row.name)).toContain('deviceId');
		expect(sqlite.prepare('SELECT * FROM session').all()).toEqual([
			{
				id: 's1',
				userId: 'u1',
				token: 'token-1',
				expiresAt: '2099-01-01T00:00:00.000Z',
				deviceId: null
			}
		]);

		const indexes = sqlite
			.prepare(
				"SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'devices' AND name NOT LIKE 'sqlite_autoindex_%'"
			)
			.all() as Array<{ name: string }>;
		expect(indexes.map((row) => row.name).sort()).toEqual([
			'idx_devices_user',
			'idx_devices_user_device'
		]);

		sqlite
			.prepare(
				"INSERT INTO devices (id, userId, deviceKey, name, type, createdAt, lastSeenAt) VALUES ('d1', 'u1', 'key-1', 'Web browser', 'web', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')"
			)
			.run();
		expect(() =>
			sqlite
				.prepare(
					"INSERT INTO devices (id, userId, deviceKey, name, type, createdAt, lastSeenAt) VALUES ('d2', 'u1', 'key-1', 'Web browser', 'web', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')"
				)
				.run()
		).toThrow();
		sqlite.close();
	});
});
