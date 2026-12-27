import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createTestDb, destroyTestDb } from '../../../test/db-helper';

const testDb = createTestDb();
const SAMPLE_SYSTEM = vi.hoisted(() => ({
	distro: 'debian',
	os_version: '13',
	kernel: '6.18',
	cpu_model: 'AMD Ryzen 9 7950X 16-Core Processor',
	cores: 16,
	memory_gb: 32,
	gpu: ['nvidia']
}));

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	}
}));
vi.mock('#lib/server/system-info.js', () => ({
	readSystemInfo: vi.fn(async () => SAMPLE_SYSTEM)
}));

const { buildTelemetryPayload } = await import('./snapshot.js');

const NOW = new Date('2027-01-13T12:00:00Z');
const OLD = new Date(NOW.getTime() - 30 * 24 * 60 * 60 * 1000).toISOString();

const FEATURE_TABLES = [
	'libraries',
	'tracks',
	'livetv_accounts',
	'notification_connections',
	'subtitle_providers',
	'media_browser_servers',
	'download_clients',
	'indexers',
	'cinephage_api_config'
];

describe('telemetry snapshot', () => {
	beforeAll(() => {
		const db = testDb.sqlite;
		for (const table of FEATURE_TABLES) {
			db.prepare(`DELETE FROM ${table}`).run();
		}
		const insert = (sql: string, ...params: unknown[]) => db.prepare(sql).run(...params);

		insert(
			`INSERT INTO libraries (id, name, slug, media_type) VALUES ('lib-music', 'Music', 'music', 'music')`
		);
		insert(
			`INSERT INTO indexers (id, name, definition_id, base_url) VALUES ('idx-1', 'Indexer', 'def', 'https://indexer.test')`
		);
		for (let i = 1; i <= 2; i++) {
			insert(
				`INSERT INTO download_clients (id, name, implementation, host, port) VALUES (?, ?, 'qbittorrent', 'localhost', 8080)`,
				`dc-${i}`,
				`Client ${i}`
			);
		}
		insert(
			`INSERT INTO media_browser_servers (id, name, server_type, host, api_key) VALUES ('ms-1', 'Jelly', 'jellyfin', 'http://jelly', 'key')`
		);
		for (let i = 1; i <= 2; i++) {
			insert(
				`INSERT INTO media_browser_servers (id, name, server_type, host, api_key) VALUES (?, ?, 'plex', 'http://plex', 'key')`,
				`ms-p${i}`,
				`Plex ${i}`
			);
		}
		insert(
			`INSERT INTO subtitle_providers (id, name, implementation) VALUES ('sp-1', 'Subs', 'opensubtitles')`
		);
		insert(
			`INSERT INTO notification_connections (id, name, provider, events, config, created_at, updated_at)
			 VALUES ('nc-1', 'Notify', 'discord', '[]', '{}', ?, ?)`,
			OLD,
			OLD
		);
		insert(`INSERT INTO livetv_accounts (id, name, provider_type) VALUES ('lt-1', 'Live', 'm3u')`);
		insert(
			`INSERT INTO cinephage_api_config (id, enabled, api_key) VALUES (1, 1, 'encrypted-key')`
		);
	});
	afterAll(() => destroyTestDb(testDb));

	it('builds the v1 snapshot with install metadata, system specs and feature booleans only', async () => {
		const reportId = '22222222-3333-4444-8555-666666666666';
		const payload = await buildTelemetryPayload({
			now: NOW,
			installedAt: new Date(NOW.getTime() - 10 * 24 * 60 * 60 * 1000),
			installId: '11111111-2222-4333-8444-555555555555',
			reportId
		});

		expect(payload).toEqual({
			schema_version: 1,
			report_id: reportId,
			install_id: '11111111-2222-4333-8444-555555555555',
			version: expect.any(String),
			install: expect.any(String),
			age: '1-4w',
			platform: expect.any(String),
			arch: expect.any(String),
			system: SAMPLE_SYSTEM,
			features: {
				cinephage_network: true,
				indexers: true,
				download_clients: true,
				media_servers: { jellyfin: true, plex: true, emby: false },
				subtitles: true,
				notifications: true,
				live_tv: true,
				music: true
			}
		});
	});

	it('sends false for every feature when nothing is configured and no ID', async () => {
		const db = testDb.sqlite;
		for (const table of FEATURE_TABLES) {
			db.prepare(`DELETE FROM ${table}`).run();
		}

		const payload = await buildTelemetryPayload({ now: NOW, installedAt: null });

		expect(payload.features).toEqual({
			cinephage_network: false,
			indexers: false,
			download_clients: false,
			media_servers: { jellyfin: false, plex: false, emby: false },
			subtitles: false,
			notifications: false,
			live_tv: false,
			music: false
		});
		expect(payload.install_id).toBeUndefined();
	});
});
