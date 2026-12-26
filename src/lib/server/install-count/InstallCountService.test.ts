import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestDb, destroyTestDb } from '../../../test/db-helper';
import { settings, user } from '#lib/server/db/schema.js';

const testDb = createTestDb();

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	}
}));

const { getInstallCountStatus, sendInstallCountIfDue, setInstallCountEnabled } =
	await import('./InstallCountService.js');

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

	it('sends the shown message and nothing else', async () => {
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
});
