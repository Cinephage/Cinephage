import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestDb, destroyTestDb } from '../../../test/db-helper';
import { TELEMETRY_OMITTABLE_FIELDS } from '#lib/shared/install-count.js';
import {
	cinephageApiConfig,
	downloadClients,
	indexers,
	libraries,
	livetvAccounts,
	mediaBrowserServers,
	notificationConnections,
	settings,
	subtitleProviders,
	user
} from '#lib/server/db/schema.js';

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
const SAMPLE_GPU = vi.hoisted(() => [
	{
		vendor: 'nvidia',
		model: 'NVIDIA GeForce RTX 4070 SUPER',
		encoder: 'nvenc',
		works: true,
		tonemap: false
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
	cleanHardwareName: (value: string | undefined) => value?.trim() || null
}));
vi.mock('#lib/server/settings/playback.js', () => ({
	getPlaybackSettings: vi.fn(async () => SAMPLE_PLAYBACK)
}));
vi.mock('#lib/server/playback/graphics-cards.js', () => ({
	listGraphicsCards: vi.fn(async () => [
		{
			encoder: 'nvenc',
			id: '0',
			name: 'NVIDIA GeForce RTX 4070 SUPER',
			works: true,
			tonemap: false,
			problem: null,
			error: null
		}
	])
}));

const {
	getInstallCountStatus,
	hasInstallCountAnswer,
	sendInstallCountIfDue,
	setInstallCountEnabled,
	setInstallCountOmitted
} = await import('./InstallCountService.js');

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const DAY_MS = 24 * 60 * 60 * 1000;
/** A Wednesday. */
const NOW = new Date('2027-01-13T12:00:00Z');
const later = (days: number) => new Date(NOW.getTime() + days * DAY_MS);

const EMPTY_FEATURES = {
	cinephage_network: false,
	indexers: false,
	download_clients: [],
	media_servers: { jellyfin: false, plex: false, emby: false },
	subtitles: [],
	notifications: [],
	live_tv: [],
	music: false
};

describe('install count', () => {
	const gateway = vi.fn<typeof fetch>();

	beforeEach(() => {
		testDb.db.delete(settings).run();
		testDb.db.delete(user).run();
		testDb.db.delete(libraries).run();
		testDb.db.delete(cinephageApiConfig).run();
		testDb.db.delete(downloadClients).run();
		testDb.db.delete(subtitleProviders).run();
		testDb.db.delete(notificationConnections).run();
		testDb.db.delete(livetvAccounts).run();
		testDb.db.delete(mediaBrowserServers).run();
		testDb.db.delete(indexers).run();
		gateway.mockReset().mockImplementation(async () => new Response(null, { status: 204 }));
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

	it('remembers a no as an answer, so that nobody is asked again', async () => {
		expect(await hasInstallCountAnswer()).toBe(false);
		await setInstallCountEnabled(false);
		expect(await hasInstallCountAnswer()).toBe(true);
		expect((await getInstallCountStatus()).enabled).toBe(false);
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
			system: { ...SAMPLE_HOST, gpu: SAMPLE_GPU },
			runtime: SAMPLE_RUNTIME,
			playback: {
				transcode_acceleration: 'auto',
				hardware_decode: true,
				hardware_tonemap: true,
				adaptive_bitrate: 'auto'
			},
			features: EMPTY_FEATURES
		});
		expect(sent.report_id).toMatch(UUID_PATTERN);
		expect(sent.install_id).toMatch(UUID_PATTERN);
		expect(sent.platform).toBeDefined();
		expect(sent.arch).toBeDefined();

		const status = await getInstallCountStatus(NOW);
		const { report_id: _sentReport, ...sentWithoutReport } = sent;
		const { report_id: _statusReport, ...statusWithoutReport } = status.payload;
		expect(statusWithoutReport).toEqual(sentWithoutReport);
		expect(status.lastSentAt).toBe(NOW.toISOString());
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
		expect(accepted.install_id).toBe(failed.install_id);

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

	it('has an installation ID before any account and keeps it across toggles', async () => {
		// No accounts exist in this test; the ID does not depend on one.
		expect(testDb.sqlite.prepare('SELECT COUNT(*) AS n FROM user').get()).toEqual({ n: 0 });
		const initial = await getInstallCountStatus(NOW);
		expect(initial.enabled).toBeNull();
		expect(initial.payload.install_id).toMatch(UUID_PATTERN);
		const first = initial.payload.install_id;

		await setInstallCountEnabled(true);
		let status = await getInstallCountStatus(NOW);
		expect(status.payload.install_id).toBe(first);

		expect(await sendInstallCountIfDue(NOW)).toBe(true);
		const sent = JSON.parse(String(gateway.mock.calls[0]?.[1]?.body));
		expect(sent.install_id).toBe(first);

		await setInstallCountEnabled(false);
		status = await getInstallCountStatus(NOW);
		expect(status.enabled).toBe(false);
		expect(status.payload.install_id).toBe(first);

		await sendInstallCountIfDue(later(14));
		expect(gateway).toHaveBeenCalledTimes(1);

		await setInstallCountEnabled(true);
		status = await getInstallCountStatus(NOW);
		expect(status.payload.install_id).toBe(first);
	});

	it('leaves out optional rows and names them in omitted', async () => {
		await setInstallCountEnabled(true);
		await setInstallCountOmitted(['features.subtitles', 'system.gpu']);
		let status = await getInstallCountStatus(NOW);
		expect(status.payload.omitted).toEqual(['system.gpu', 'features.subtitles']);
		expect(status.payload.install_id).toMatch(UUID_PATTERN);
		expect(status.payload.system?.gpu).toBeUndefined();
		expect(status.payload.system?.cpu_model).toBe(SAMPLE_HOST.cpu_model);
		expect(status.payload.features?.subtitles).toBeUndefined();
		expect(status.payload.features?.music).toBe(false);

		expect(await sendInstallCountIfDue(NOW)).toBe(true);
		const sent = JSON.parse(String(gateway.mock.calls[0]?.[1]?.body));
		expect(sent.omitted).toEqual(['system.gpu', 'features.subtitles']);
		expect(sent.install_id).toBe(status.payload.install_id);
		expect(sent.system.gpu).toBeUndefined();
		expect(sent.system.cpu_model).toBe(SAMPLE_HOST.cpu_model);
		expect(sent.features.subtitles).toBeUndefined();
		expect(sent.features.music).toBe(false);

		// Clearing the omission restores the fields and keeps the same ID.
		await setInstallCountOmitted([]);
		status = await getInstallCountStatus(NOW);
		expect(status.payload.omitted).toBeUndefined();
		expect(status.payload.system?.gpu).toHaveLength(1);
	});

	it('always includes the installation ID, ignoring a legacy omission for it', async () => {
		await setInstallCountEnabled(true);
		await setInstallCountOmitted(['install_id', 'system.gpu']);
		const status = await getInstallCountStatus(NOW);
		expect(status.payload.omitted).toEqual(['system.gpu']);
		expect(status.payload.install_id).toMatch(UUID_PATTERN);

		expect(await sendInstallCountIfDue(NOW)).toBe(true);
		const sent = JSON.parse(String(gateway.mock.calls[0]?.[1]?.body));
		expect(sent.install_id).toBe(status.payload.install_id);
	});

	it('can omit every optional row and still sends base metadata with the ID', async () => {
		await setInstallCountEnabled(true);
		await setInstallCountOmitted([...TELEMETRY_OMITTABLE_FIELDS]);
		const status = await getInstallCountStatus(NOW);
		expect(status.payload.omitted).toEqual([...TELEMETRY_OMITTABLE_FIELDS]);
		expect(status.payload.install_id).toMatch(UUID_PATTERN);
		expect(status.payload.system).toBeUndefined();
		expect(status.payload.runtime).toBeUndefined();
		expect(status.payload.playback).toBeUndefined();
		expect(status.payload.features).toBeUndefined();
		expect(status.payload.version).toBeTruthy();
	});
});
