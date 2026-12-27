import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestDb, destroyTestDb } from '../../../test/db-helper';
import { cinephageApiConfig, libraries, settings, user } from '#lib/server/db/schema.js';

const testDb = createTestDb();

const mocks = vi.hoisted(() => ({
	registered: false,
	recordTelemetryInstall: vi.fn(),
	clearTelemetryInstall: vi.fn()
}));

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	}
}));

vi.mock('#lib/server/cinephage/settings/CinephageSettingsService.js', () => ({
	getCinephageSettingsService: () => ({
		getConfig: async () => ({ installKey: { registered: mocks.registered } })
	})
}));

vi.mock('#lib/server/cinephage/core/CinephageCore.js', () => ({
	getCinephageCore: () => ({
		recordTelemetryInstall: mocks.recordTelemetryInstall,
		clearTelemetryInstall: mocks.clearTelemetryInstall
	})
}));

const {
	getInstallCountStatus,
	sendInstallCountIfDue,
	setInstallCountEnabled,
	setInstallCountIdEnabled,
	setInstallCountSections
} = await import('./InstallCountService.js');

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const DAY_MS = 24 * 60 * 60 * 1000;
/** A Wednesday. */
const NOW = new Date('2027-01-13T12:00:00Z');
const later = (days: number) => new Date(NOW.getTime() + days * DAY_MS);

const EMPTY_SECTIONS = {
	users: { total: '0', admins: '0', active_7d: '0' },
	libraries: { movie: '0', tv: '0', music: '0' },
	catalog: { movies: '0', series: '0', episodes: '0', albums: '0', tracks: '0' },
	features: {
		cinephage_network: 'off',
		indexers: '0',
		download_clients: '0',
		media_servers: { jellyfin: '0', plex: '0', emby: '0' },
		subtitles_providers: '0',
		notifications: '0',
		live_tv_accounts: '0',
		live_tv_channels: '0',
		music: false,
		requests_7d: '0',
		watchlists: '0',
		smart_lists: '0',
		cleanup_rules: '0'
	},
	activity: { downloads_7d: '0', plays_7d: '0' }
};

describe('install count', () => {
	const gateway = vi.fn<typeof fetch>();

	beforeEach(() => {
		testDb.db.delete(settings).run();
		testDb.db.delete(user).run();
		testDb.db.delete(libraries).run();
		testDb.db.delete(cinephageApiConfig).run();
		gateway.mockReset().mockImplementation(async () => new Response(null, { status: 204 }));
		mocks.registered = false;
		mocks.recordTelemetryInstall.mockReset().mockResolvedValue(undefined);
		mocks.clearTelemetryInstall.mockReset().mockResolvedValue(undefined);
		vi.stubGlobal('fetch', gateway);
		vi.stubEnv('APP_VERSION', 'v0.19.0');
		vi.stubEnv('CINEPHAGE_INSTALL', 'docker');
		vi.stubEnv('HOST_OS', '');
		vi.stubEnv('CINEPHAGE_COUNT_URL', '');
	});
	afterEach(() => {
		vi.unstubAllGlobals();
		vi.unstubAllEnvs();
	});
	afterAll(() => destroyTestDb(testDb));

	it('sends nothing before a yes, nor after a no', async () => {
		expect((await getInstallCountStatus()).enabled).toBeNull();
		await sendInstallCountIfDue(NOW);
		await setInstallCountEnabled(false);
		await sendInstallCountIfDue(NOW);
		expect(gateway).not.toHaveBeenCalled();
	});

	it('does not treat an answer to an older report shape as consent', async () => {
		testDb.db.insert(settings).values({ key: 'install_count_enabled', value: 'true' }).run();
		expect((await getInstallCountStatus()).enabled).toBeNull();
		expect(await sendInstallCountIfDue(NOW)).toBe(false);
	});

	it('stops as soon as the answer changes to no', async () => {
		await setInstallCountEnabled(true);
		await sendInstallCountIfDue(NOW);
		await setInstallCountEnabled(false);
		await sendInstallCountIfDue(later(14));
		expect(gateway).toHaveBeenCalledTimes(1);
	});

	it('sends the shown full message and nothing else by default', async () => {
		testDb.db
			.insert(user)
			.values({
				id: 'u',
				email: 'admin@example.com',
				createdAt: later(-60).toISOString(),
				updatedAt: later(-60).toISOString()
			})
			.run();
		await setInstallCountEnabled(true);
		expect(await sendInstallCountIfDue(NOW)).toBe(true);

		const [url, request] = gateway.mock.calls[0];
		expect(url).toBe('https://api.cinephage.net/api/v1/count');
		expect(request?.headers).toEqual({ 'Content-Type': 'application/json' });
		const sent = JSON.parse(String(request?.body));
		expect(sent).toMatchObject({
			schema_version: 1,
			version: '0.19.0',
			install: 'docker',
			age: '1-6m',
			...EMPTY_SECTIONS,
			users: { total: '1', admins: '0', active_7d: '0' }
		});
		expect(sent.report_id).toMatch(UUID_PATTERN);
		expect(sent.platform).toBeDefined();
		expect(sent.arch).toBeDefined();

		const status = await getInstallCountStatus(NOW);
		const { report_id: _sentReport, ...sentWithoutReport } = sent;
		const { report_id: _statusReport, ...statusWithoutReport } = status.payload;
		expect(statusWithoutReport).toEqual(sentWithoutReport);
		expect(status.lastSentAt).toBe(NOW.toISOString());
		expect(status.sections).toEqual({
			users: true,
			libraries: true,
			catalog: true,
			features: true,
			activity: true
		});
		expect(mocks.recordTelemetryInstall).not.toHaveBeenCalled();
	});

	it('is sent once a week and reuses the report id across retries', async () => {
		await setInstallCountEnabled(true);
		gateway.mockImplementationOnce(async () => new Response(null, { status: 401 }));
		expect(await sendInstallCountIfDue(NOW)).toBe(false);
		const failed = JSON.parse(String(gateway.mock.calls[0]?.[1]?.body));
		expect(failed.report_id).toMatch(UUID_PATTERN);

		expect(await sendInstallCountIfDue(later(1))).toBe(true);
		const accepted = JSON.parse(String(gateway.mock.calls[1]?.[1]?.body));
		expect(accepted.report_id).toBe(failed.report_id);

		// Every hour for three calendar weeks, starting Wednesday.
		for (let hour = 0; hour < 24 * 18; hour++) await sendInstallCountIfDue(later(hour / 24));
		expect(gateway.mock.calls.length).toBeGreaterThan(3);
	});

	it.each([
		['the gateway is unreachable', () => Promise.reject(new TypeError('fetch failed'))],
		['the gateway refuses', async () => new Response(null, { status: 401 })],
		['another page answers', async () => new Response('<html>', { status: 200 })]
	])('tries again the next day when %s', async (_, answer) => {
		gateway.mockImplementationOnce(answer);
		await setInstallCountEnabled(true);
		expect(await sendInstallCountIfDue(NOW)).toBe(false);
		expect((await getInstallCountStatus()).lastSentAt).toBeNull();

		await sendInstallCountIfDue(later(0.5));
		expect(gateway).toHaveBeenCalledTimes(1);
		expect(await sendInstallCountIfDue(later(1))).toBe(true);
	});

	it('can turn individual sections off and omits them from the message', async () => {
		await setInstallCountEnabled(true);
		await setInstallCountSections({
			users: false,
			libraries: false,
			features: false,
			activity: false
		});
		const status = await getInstallCountStatus(NOW);
		expect(status.sections).toEqual({
			users: false,
			libraries: false,
			catalog: true,
			features: false,
			activity: false
		});
		expect(status.payload.users).toBeUndefined();
		expect(status.payload.libraries).toBeUndefined();
		expect(status.payload.features).toBeUndefined();
		expect(status.payload.activity).toBeUndefined();
		expect(status.payload.catalog).toEqual(EMPTY_SECTIONS.catalog);

		expect(await sendInstallCountIfDue(NOW)).toBe(true);
		const sent = JSON.parse(String(gateway.mock.calls[0]?.[1]?.body));
		expect(sent.users).toBeUndefined();
		expect(sent.libraries).toBeUndefined();
		expect(sent.features).toBeUndefined();
		expect(sent.activity).toBeUndefined();
		expect(sent.catalog).toEqual(EMPTY_SECTIONS.catalog);
	});

	it('requires the telemetry opt-in before an installation ID can be turned on', async () => {
		await expect(setInstallCountIdEnabled(true)).rejects.toMatchObject({
			code: 'count_not_enabled'
		});
		await setInstallCountEnabled(false);
		await expect(setInstallCountIdEnabled(true)).rejects.toMatchObject({
			code: 'count_not_enabled'
		});
	});

	it('adds a stable installation ID only after the separate ID opt-in', async () => {
		await setInstallCountEnabled(true);
		let status = await getInstallCountStatus(NOW);
		expect(status.idEnabled).toBe(false);
		expect(status.payload.install_id).toBeUndefined();

		await setInstallCountIdEnabled(true);
		status = await getInstallCountStatus(NOW);
		expect(status.idEnabled).toBe(true);
		const id = status.payload.install_id;
		expect(id).toMatch(UUID_PATTERN);

		expect(await sendInstallCountIfDue(NOW)).toBe(true);
		const sent = JSON.parse(String(gateway.mock.calls[0]?.[1]?.body));
		expect(sent.install_id).toBe(id);
		expect((await getInstallCountStatus(later(1))).payload.install_id).toBe(id);
	});

	it('records the installation ID through the API when a Network key is registered', async () => {
		mocks.registered = true;
		await setInstallCountEnabled(true);
		await setInstallCountIdEnabled(true);
		const id = (await getInstallCountStatus(NOW)).payload.install_id;

		expect(await sendInstallCountIfDue(NOW)).toBe(true);
		expect(mocks.recordTelemetryInstall).toHaveBeenCalledWith(id);
	});

	it('still sends the report when recording the installation ID fails', async () => {
		mocks.registered = true;
		mocks.recordTelemetryInstall.mockRejectedValueOnce(new Error('API down'));
		await setInstallCountEnabled(true);
		await setInstallCountIdEnabled(true);
		const id = (await getInstallCountStatus(NOW)).payload.install_id;

		expect(await sendInstallCountIfDue(NOW)).toBe(true);
		const sent = JSON.parse(String(gateway.mock.calls[0]?.[1]?.body));
		expect(sent.install_id).toBe(id);
	});

	it('deletes the ID when turned off, clears the API record, and generates a new one when turned on', async () => {
		mocks.registered = true;
		await setInstallCountEnabled(true);
		await setInstallCountIdEnabled(true);
		const first = (await getInstallCountStatus(NOW)).payload.install_id;
		expect(first).toMatch(UUID_PATTERN);

		await setInstallCountIdEnabled(false);
		await vi.waitFor(() => expect(mocks.clearTelemetryInstall).toHaveBeenCalledTimes(1));
		let status = await getInstallCountStatus(NOW);
		expect(status.idEnabled).toBe(false);
		expect(status.payload.install_id).toBeUndefined();

		await setInstallCountIdEnabled(true);
		status = await getInstallCountStatus(NOW);
		expect(status.payload.install_id).toMatch(UUID_PATTERN);
		expect(status.payload.install_id).not.toBe(first);
	});

	it('turning telemetry off clears the installation ID and its API record', async () => {
		mocks.registered = true;
		await setInstallCountEnabled(true);
		await setInstallCountIdEnabled(true);
		const id = (await getInstallCountStatus(NOW)).payload.install_id;

		await setInstallCountEnabled(false);
		await vi.waitFor(() => expect(mocks.clearTelemetryInstall).toHaveBeenCalledTimes(1));
		const status = await getInstallCountStatus(NOW);
		expect(status.enabled).toBe(false);
		expect(status.idEnabled).toBe(false);
		expect(status.payload.install_id).toBeUndefined();
		expect(status.payload.install_id).not.toBe(id);
	});
});
