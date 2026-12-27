import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestDb, destroyTestDb } from '../../../test/db-helper';
import { settings, user } from '#lib/server/db/schema.js';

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
	setInstallCountIdEnabled
} = await import('./InstallCountService.js');

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const DAY_MS = 24 * 60 * 60 * 1000;
/** A Wednesday. */
const NOW = new Date('2027-01-13T12:00:00Z');
const later = (days: number) => new Date(NOW.getTime() + days * DAY_MS);

describe('install count', () => {
	const gateway = vi.fn<typeof fetch>();

	beforeEach(() => {
		testDb.db.delete(settings).run();
		testDb.db.delete(user).run();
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

	it('stops as soon as the answer changes to no', async () => {
		await setInstallCountEnabled(true);
		await sendInstallCountIfDue(NOW);
		await setInstallCountEnabled(false);
		await sendInstallCountIfDue(later(14));
		expect(gateway).toHaveBeenCalledTimes(1);
	});

	it('sends the shown message and nothing else by default', async () => {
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
		expect(sent).toEqual({ version: '0.19.0', install: 'docker', age: '1-6m' });

		const status = await getInstallCountStatus(NOW);
		expect(status.payload).toEqual(sent);
		expect(status.lastSentAt).toBe(NOW.toISOString());
		expect(mocks.recordTelemetryInstall).not.toHaveBeenCalled();
	});

	it('is counted once a week', async () => {
		await setInstallCountEnabled(true);
		// Every hour for three calendar weeks, Wednesday to Sunday of the third.
		for (let hour = 0; hour < 24 * 18; hour++) await sendInstallCountIfDue(later(hour / 24));
		expect(gateway).toHaveBeenCalledTimes(3);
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

	it('requires the count opt-in before an installation ID can be turned on', async () => {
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
		expect(sent).toEqual({
			version: '0.19.0',
			install: 'docker',
			age: '0-1w',
			install_id: id
		});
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
});
