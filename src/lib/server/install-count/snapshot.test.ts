import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createTestDb, destroyTestDb } from '../../../test/db-helper';

const testDb = createTestDb();
const SAMPLE_HOST = vi.hoisted(() => ({
	distro: 'debian',
	os_version: '13',
	kernel: '6.18',
	cpu_model: 'AMD Ryzen 9 7950X 16-Core Processor',
	cores: 16,
	memory_gb: 32
}));
const SAMPLE_RUNTIME = vi.hoisted(() => ({
	node: 'v22.11.0',
	ffmpeg: '7.1.2-0+deb13u1',
	database_schema_version: 238
}));
const SAMPLE_PLAYBACK = vi.hoisted(() => ({
	transcodeAcceleration: 'auto',
	transcodeHardwareDecode: true,
	transcodeHardwareTonemap: true,
	adaptiveBitrate: 'auto'
}));
const SAMPLE_CARDS = vi.hoisted(() => [
	{
		encoder: 'nvenc',
		id: '0',
		name: 'NVIDIA GeForce RTX 4070 SUPER',
		works: true,
		tonemap: false,
		problem: null,
		error: null
	},
	{
		encoder: 'vaapi',
		id: '/dev/dri/renderD128',
		name: 'Intel',
		works: true,
		tonemap: true,
		problem: null,
		error: null
	},
	{
		encoder: 'vaapi',
		id: '/dev/dri/renderD129',
		name: 'AMD Radeon RX 7800 XT',
		works: false,
		tonemap: false,
		problem: 'encode',
		error: 'no encoder'
	}
]);

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	}
}));
vi.mock('#lib/server/system-info.js', () => ({
	readSystemInfo: vi.fn(async () => SAMPLE_HOST),
	readRuntimeInfo: vi.fn(async () => SAMPLE_RUNTIME),
	cleanHardwareName: (value: string | undefined) => {
		const cleaned = value?.replace(/\s+/g, ' ').trim();
		return cleaned && cleaned.toLowerCase() !== 'unknown' ? cleaned.slice(0, 80).trimEnd() : null;
	}
}));
vi.mock('#lib/server/settings/playback.js', () => ({
	getPlaybackSettings: vi.fn(async () => SAMPLE_PLAYBACK)
}));
vi.mock('#lib/server/playback/graphics-cards.js', () => ({
	listGraphicsCards: vi.fn(async () => SAMPLE_CARDS)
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
		insert(
			`INSERT INTO download_clients (id, name, implementation, host, port) VALUES ('dc-1', 'Client', 'qbittorrent', 'localhost', 8080)`
		);
		insert(
			`INSERT INTO download_clients (id, name, implementation, host, port) VALUES ('dc-2', 'Client 2', 'sabnzbd', 'localhost', 8080)`
		);
		insert(
			`INSERT INTO download_clients (id, name, implementation, host, port) VALUES ('dc-3', 'Legacy', 'nzb-mount', 'localhost', 8080)`
		);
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
			`INSERT INTO subtitle_providers (id, name, implementation) VALUES ('sp-2', 'Subs 2', 'subdl')`
		);
		insert(
			`INSERT INTO notification_connections (id, name, provider, events, config, created_at, updated_at)
			 VALUES ('nc-1', 'Notify', 'discord', '[]', '{}', ?, ?)`,
			OLD,
			OLD
		);
		insert(
			`INSERT INTO notification_connections (id, name, provider, events, config, created_at, updated_at)
			 VALUES ('nc-2', 'Unknown', 'bogus', '[]', '{}', ?, ?)`,
			OLD,
			OLD
		);
		insert(`INSERT INTO livetv_accounts (id, name, provider_type) VALUES ('lt-1', 'Live', 'm3u')`);
		insert(
			`INSERT INTO livetv_accounts (id, name, provider_type) VALUES ('lt-2', 'Portal', 'stalker')`
		);
		insert(
			`INSERT INTO cinephage_api_config (id, enabled, api_key) VALUES (1, 1, 'encrypted-key')`
		);
	});
	afterAll(() => destroyTestDb(testDb));

	it('builds the v1 snapshot with system, runtime, playback and allowlisted service ids', async () => {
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
			system: {
				...SAMPLE_HOST,
				gpu: [
					{
						vendor: 'nvidia',
						model: 'NVIDIA GeForce RTX 4070 SUPER',
						encoder: 'nvenc',
						works: true,
						tonemap: false
					},
					{
						vendor: 'intel',
						model: null,
						encoder: 'vaapi',
						works: true,
						tonemap: true
					},
					{
						vendor: 'amd',
						model: 'AMD Radeon RX 7800 XT',
						encoder: 'vaapi',
						works: false,
						tonemap: false
					}
				]
			},
			runtime: SAMPLE_RUNTIME,
			playback: {
				transcode_acceleration: 'auto',
				hardware_decode: true,
				hardware_tonemap: true,
				adaptive_bitrate: 'auto'
			},
			features: {
				cinephage_network: true,
				indexers: true,
				download_clients: ['qbittorrent', 'sabnzbd'],
				media_servers: { jellyfin: true, plex: true, emby: false },
				subtitles: ['opensubtitles', 'subdl'],
				notifications: ['discord'],
				live_tv: ['m3u', 'stalker'],
				music: true
			}
		});
	});

	it('sends false and empty lists when nothing is configured and no ID', async () => {
		const db = testDb.sqlite;
		for (const table of FEATURE_TABLES) {
			db.prepare(`DELETE FROM ${table}`).run();
		}

		const payload = await buildTelemetryPayload({
			now: NOW,
			installedAt: null,
			installId: '11111111-2222-4333-8444-555555555555'
		});

		expect(payload.features).toEqual({
			cinephage_network: false,
			indexers: false,
			download_clients: [],
			media_servers: { jellyfin: false, plex: false, emby: false },
			subtitles: [],
			notifications: [],
			live_tv: [],
			music: false
		});
		expect(payload.install_id).toBe('11111111-2222-4333-8444-555555555555');
	});

	it('does not count the built-in indexer as one the user added', async () => {
		testDb.sqlite.prepare('DELETE FROM indexers').run();
		testDb.sqlite
			.prepare(
				`INSERT INTO indexers (id, name, definition_id, base_url, is_built_in) VALUES ('idx-own', 'Cinephage Library', 'cinephage-stream', 'https://api.cinephage.net', 1)`
			)
			.run();

		const payload = await buildTelemetryPayload({
			now: NOW,
			installedAt: null,
			installId: '11111111-2222-4333-8444-555555555555'
		});
		expect(payload.features?.indexers).toBe(false);
	});

	it('drops omitted rows and records them in canonical order', async () => {
		const payload = await buildTelemetryPayload({
			now: NOW,
			installedAt: null,
			installId: '11111111-2222-4333-8444-555555555555',
			omitted: [
				'features.subtitles',
				'system.gpu',
				'system.os',
				'runtime.ffmpeg',
				'playback.hardware_decode'
			]
		});
		expect(payload.omitted).toEqual([
			'system.os',
			'system.gpu',
			'runtime.ffmpeg',
			'playback.hardware_decode',
			'features.subtitles'
		]);
		expect(payload.install_id).toBe('11111111-2222-4333-8444-555555555555');
		expect(payload.system?.distro).toBeUndefined();
		expect(payload.system?.os_version).toBeUndefined();
		expect(payload.system?.kernel).toBe(SAMPLE_HOST.kernel);
		expect(payload.system?.gpu).toBeUndefined();
		expect(payload.runtime?.node).toBe(SAMPLE_RUNTIME.node);
		expect(payload.runtime?.ffmpeg).toBeUndefined();
		expect(payload.playback?.hardware_decode).toBeUndefined();
		expect(payload.playback?.transcode_acceleration).toBe('auto');
		expect(payload.features?.subtitles).toBeUndefined();
	});

	it('omits entire groups when every field in them is left out', async () => {
		const payload = await buildTelemetryPayload({
			now: NOW,
			installedAt: null,
			installId: '11111111-2222-4333-8444-555555555555',
			omitted: [
				'system.os',
				'system.kernel',
				'system.cpu_model',
				'system.cores',
				'system.memory_gb',
				'system.gpu'
			]
		});
		expect(payload.system).toBeUndefined();
		expect(payload.omitted).toHaveLength(6);
		expect(payload.install_id).toBe('11111111-2222-4333-8444-555555555555');
	});

	it('ignores a legacy omission for the installation ID', async () => {
		const payload = await buildTelemetryPayload({
			now: NOW,
			installedAt: null,
			installId: '11111111-2222-4333-8444-555555555555',
			omitted: ['install_id']
		});
		expect(payload.install_id).toBe('11111111-2222-4333-8444-555555555555');
		expect(payload.omitted).toBeUndefined();
	});
});
