import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createTestDb, destroyTestDb } from '../../../test/db-helper';

const testDb = createTestDb();

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	}
}));

const { buildTelemetryPayload } = await import('./snapshot.js');

const NOW = new Date('2027-01-13T12:00:00Z');
const OLD = new Date(NOW.getTime() - 30 * 24 * 60 * 60 * 1000).toISOString();

const ALL_SECTIONS = {
	users: true,
	libraries: true,
	catalog: true,
	features: true,
	activity: true
};

describe('telemetry snapshot', () => {
	beforeAll(() => {
		const db = testDb.sqlite;
		for (const table of [
			'playback_progress',
			'download_history',
			'cleanup_rules',
			'smart_lists',
			'watchlist_accounts',
			'requests',
			'livetv_channels',
			'livetv_accounts',
			'notification_connections',
			'subtitle_providers',
			'media_browser_servers',
			'download_clients',
			'indexers',
			'series',
			'movies',
			'libraries',
			'cinephage_api_config',
			'user'
		]) {
			db.prepare(`DELETE FROM ${table}`).run();
		}
		const insert = (sql: string, ...params: unknown[]) => db.prepare(sql).run(...params);

		insert(
			`INSERT INTO user (id, email, role, createdAt, updatedAt, lastActiveAt)
			 VALUES ('u-admin', 'admin@example.com', 'admin', ?, ?, ?)`,
			OLD,
			OLD,
			NOW.toISOString()
		);
		insert(
			`INSERT INTO user (id, email, role, createdAt, updatedAt, lastActiveAt)
			 VALUES ('u-viewer', 'viewer@example.com', 'user', ?, ?, NULL)`,
			OLD,
			OLD
		);

		insert(
			`INSERT INTO libraries (id, name, slug, media_type) VALUES ('lib-movie', 'Movies', 'movies', 'movie')`
		);
		insert(
			`INSERT INTO libraries (id, name, slug, media_type) VALUES ('lib-tv', 'TV', 'tv', 'tv')`
		);
		insert(
			`INSERT INTO libraries (id, name, slug, media_type) VALUES ('lib-music', 'Music', 'music', 'music')`
		);

		for (let i = 1; i <= 3; i++) {
			insert(
				`INSERT INTO movies (id, tmdb_id, title, path) VALUES (?, ?, ?, ?)`,
				`movie-${i}`,
				i,
				`Movie ${i}`,
				`/movies/${i}`
			);
		}
		for (let i = 1; i <= 2; i++) {
			insert(
				`INSERT INTO series (id, tmdb_id, title, path) VALUES (?, ?, ?, ?)`,
				`series-${i}`,
				100 + i,
				`Series ${i}`,
				`/tv/${i}`
			);
		}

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
		for (let i = 1; i <= 2; i++) {
			insert(
				`INSERT INTO livetv_channels (id, account_id, provider_type, external_id, name)
				 VALUES (?, 'lt-1', 'm3u', ?, ?)`,
				`ltc-${i}`,
				`ext-${i}`,
				`Channel ${i}`
			);
		}
		insert(
			`INSERT INTO requests (id, media_type, title, requested_by, created_at, updated_at)
			 VALUES ('req-1', 'movie', 'A request', 'u-viewer', ?, ?)`,
			NOW.toISOString(),
			NOW.toISOString()
		);
		insert(
			`INSERT INTO watchlist_accounts (id, user_id, provider, access_token, created_at)
			 VALUES ('wl-1', 'u-admin', 'trakt', 'token', ?)`,
			OLD
		);
		insert(
			`INSERT INTO smart_lists (id, name, media_type, filters) VALUES ('sl-1', 'List', 'movie', '{}')`
		);
		insert(
			`INSERT INTO cleanup_rules (id, name, scope, condition, days, created_at) VALUES ('cr-1', 'Rule', 'movies', 'days_since_played', 90, ?)`,
			OLD
		);
		insert(
			`INSERT INTO download_history (id, title, status, imported_at, created_at) VALUES ('dh-1', 'Download', 'imported', ?, ?)`,
			NOW.toISOString(),
			NOW.toISOString()
		);
		insert(
			`INSERT INTO playback_progress (user_id, kind, file_id, updated_at, created_at)
			 VALUES ('u-admin', 'movie', 'movie-1', ?, ?)`,
			NOW.toISOString(),
			NOW.toISOString()
		);
		insert(
			`INSERT INTO cinephage_api_config (id, enabled, api_key) VALUES (1, 1, 'encrypted-key')`
		);
	});
	afterAll(() => destroyTestDb(testDb));

	it('builds the complete v1 snapshot from local counts', async () => {
		const reportId = '22222222-3333-4444-8555-666666666666';
		const payload = await buildTelemetryPayload({
			now: NOW,
			installedAt: new Date(NOW.getTime() - 10 * 24 * 60 * 60 * 1000),
			installId: '11111111-2222-4333-8444-555555555555',
			sections: ALL_SECTIONS,
			reportId
		});

		expect(payload).toMatchObject({
			schema_version: 1,
			report_id: reportId,
			install_id: '11111111-2222-4333-8444-555555555555',
			version: expect.any(String),
			install: expect.any(String),
			age: '1-4w',
			platform: expect.any(String),
			arch: expect.any(String),
			users: { total: '2-5', admins: '1', active_7d: '1' },
			libraries: { movie: '1-3', tv: '1-3', music: '1-3' },
			catalog: { movies: '1-100', series: '1-100', episodes: '0', albums: '0', tracks: '0' },
			features: {
				cinephage_network: 'registered',
				indexers: '1',
				download_clients: '2-5',
				media_servers: { jellyfin: '1', plex: '2+', emby: '0' },
				subtitles_providers: '1',
				notifications: '1',
				live_tv_accounts: '1',
				live_tv_channels: '1-100',
				music: true,
				requests_7d: '1-5',
				watchlists: '1',
				smart_lists: '1',
				cleanup_rules: '1'
			},
			activity: { downloads_7d: '1-5', plays_7d: '1-5' }
		});
	});

	it('includes only the sections that are enabled', async () => {
		const payload = await buildTelemetryPayload({
			now: NOW,
			installedAt: null,
			sections: {
				users: true,
				libraries: false,
				catalog: false,
				features: false,
				activity: false
			}
		});
		expect(payload.users).toBeDefined();
		expect(payload.libraries).toBeUndefined();
		expect(payload.catalog).toBeUndefined();
		expect(payload.features).toBeUndefined();
		expect(payload.activity).toBeUndefined();
		expect(payload.install_id).toBeUndefined();
	});
});
