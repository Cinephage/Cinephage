import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRequestEvent } from '../../../test/api-helper.js';
import {
	createTestDb,
	destroyTestDb,
	clearTestDb,
	type TestDatabase
} from '../../../test/db-helper.js';
import { devices, session, user } from '#lib/server/db/schema.js';
import { hub } from '#lib/server/realtime/hub.js';
import {
	createPlaybackContextService,
	setPlaybackContextService
} from '#lib/server/playback/context/index.js';

const testDb: TestDatabase = createTestDb();

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	}
}));

const { GET } = await import('./+server.js');
const { PATCH, DELETE } = await import('./[id]/+server.js');
const { POST: SIGN_OUT } = await import('./[id]/sign-out/+server.js');

const NOW = '2026-12-30T12:00:00.000Z';
const USER_ID = 'test-user-user';
const OTHER_ID = 'test-admin-user';
const CURRENT_KEY = 'device-current-1';
const OTHER_KEY = 'device-other-123';

function event(
	method: string,
	url: string,
	options: {
		deviceKey?: string;
		body?: unknown;
		auth?: 'admin' | 'user' | false;
		params?: Record<string, string>;
	} = {}
) {
	const headers: Record<string, string> = {};
	if (options.deviceKey) headers['x-cinephage-device'] = options.deviceKey;
	const request = new Request(url, {
		method,
		headers: { 'content-type': 'application/json', ...headers },
		body: options.body === undefined ? undefined : JSON.stringify(options.body)
	});
	return createRequestEvent(request, options.params ?? {}, {
		auth: options.auth ?? 'user',
		url
	}) as never;
}

beforeEach(() => {
	hub.reset();
	clearTestDb(testDb);
	testDb.db.delete(session).run();
	testDb.db.delete(user).run();
	testDb.db
		.insert(user)
		.values([
			{
				id: USER_ID,
				email: 'user@test.local',
				username: 'viewer',
				role: 'user',
				createdAt: NOW,
				updatedAt: NOW
			},
			{
				id: OTHER_ID,
				email: 'other@test.local',
				username: 'other',
				role: 'user',
				createdAt: NOW,
				updatedAt: NOW
			}
		])
		.run();
	testDb.db
		.insert(devices)
		.values([
			{
				id: 'd-current',
				userId: USER_ID,
				deviceKey: CURRENT_KEY,
				name: 'Living Room',
				type: 'tv',
				platform: 'webos',
				appVersion: null,
				createdAt: NOW,
				lastSeenAt: '2026-01-01T00:00:00.000Z'
			},
			{
				id: 'd-other',
				userId: USER_ID,
				deviceKey: OTHER_KEY,
				name: 'Phone',
				type: 'phone',
				platform: 'android',
				appVersion: null,
				createdAt: NOW,
				lastSeenAt: '2026-02-01T00:00:00.000Z'
			},
			{
				id: 'd-foreign',
				userId: OTHER_ID,
				deviceKey: 'device-foreign-1',
				name: 'Foreign',
				type: 'web',
				platform: 'web',
				appVersion: null,
				createdAt: NOW,
				lastSeenAt: NOW
			}
		])
		.run();
	testDb.db
		.insert(session)
		.values([
			{
				id: 's-current',
				userId: USER_ID,
				token: 't-current',
				expiresAt: '2026-12-29T00:00:00.000Z',
				createdAt: NOW,
				updatedAt: NOW,
				deviceId: 'd-current'
			},
			{
				id: 's-live',
				userId: USER_ID,
				token: 't-live',
				expiresAt: '2099-01-01T00:00:00.000Z',
				createdAt: NOW,
				updatedAt: NOW,
				deviceId: 'd-current'
			},
			{
				id: 's-other',
				userId: USER_ID,
				token: 't-other',
				expiresAt: '2099-01-01T00:00:00.000Z',
				createdAt: NOW,
				updatedAt: NOW,
				deviceId: 'd-other'
			},
			{
				id: 's-foreign',
				userId: OTHER_ID,
				token: 't-foreign',
				expiresAt: '2099-01-01T00:00:00.000Z',
				createdAt: NOW,
				updatedAt: NOW,
				deviceId: 'd-foreign'
			}
		])
		.run();
	setPlaybackContextService(createPlaybackContextService({ sweepIntervalMs: 0, hub }));
});

afterEach(() => {
	setPlaybackContextService(null);
	hub.reset();
});

afterAll(() => {
	destroyTestDb(testDb);
});

describe('devices API', () => {
	it('lists own devices with current first, then online, and prunes caller expired sessions', async () => {
		const events: unknown[] = [];
		hub.register({ userId: USER_ID, deviceId: 'd-other', send: (_e, data) => events.push(data) });
		const res = await GET(event('GET', 'http://localhost/api/devices', { deviceKey: CURRENT_KEY }));
		expect(res.status).toBe(200);
		const body = (await res.json()) as {
			devices: Array<{ id: string; current: boolean; online: boolean; name: string }>;
		};
		expect(body.devices.map((row) => row.id)).toEqual(['d-current', 'd-other']);
		expect(body.devices[0]).toMatchObject({ current: true, online: false, name: 'Living Room' });
		expect(body.devices[1]).toMatchObject({ current: false, online: true, name: 'Phone' });

		const remaining = testDb.db
			.select({ id: session.id })
			.from(session)
			.all()
			.map((r) => r.id);
		expect(remaining).not.toContain('s-current');
		expect(remaining).toContain('s-live');
		expect(remaining).toContain('s-foreign');
	});

	it('requires authentication and a valid device header', async () => {
		expect((await GET(event('GET', 'http://localhost/api/devices', { auth: false }))).status).toBe(
			401
		);
		const missing = await GET(event('GET', 'http://localhost/api/devices'));
		expect(missing.status).toBe(400);
		expect(((await missing.json()) as { code: string }).code).toBe('DEVICE_REQUIRED');
		const bad = await GET(event('GET', 'http://localhost/api/devices', { deviceKey: 'x' }));
		expect(bad.status).toBe(400);
	});

	it('renames own devices and validates the name', async () => {
		const ok = await PATCH(
			event('PATCH', 'http://localhost/api/devices/d-other', {
				deviceKey: CURRENT_KEY,
				params: { id: 'd-other' },
				body: { name: '  Bedroom phone  ' }
			})
		);
		expect(ok.status).toBe(200);
		const body = (await ok.json()) as { device: { id: string; name: string; current: boolean } };
		expect(body.device).toMatchObject({ id: 'd-other', name: 'Bedroom phone', current: false });
		const stored = testDb.db
			.select()
			.from(devices)
			.all()
			.find((row) => row.id === 'd-other');
		expect(stored?.name).toBe('Bedroom phone');

		const empty = await PATCH(
			event('PATCH', 'http://localhost/api/devices/d-other', {
				deviceKey: CURRENT_KEY,
				params: { id: 'd-other' },
				body: { name: '   ' }
			})
		);
		expect(empty.status).toBe(400);
		const long = await PATCH(
			event('PATCH', 'http://localhost/api/devices/d-other', {
				deviceKey: CURRENT_KEY,
				params: { id: 'd-other' },
				body: { name: 'x'.repeat(61) }
			})
		);
		expect(long.status).toBe(400);
		const foreign = await PATCH(
			event('PATCH', 'http://localhost/api/devices/d-foreign', {
				deviceKey: CURRENT_KEY,
				params: { id: 'd-foreign' },
				body: { name: 'Mine now' }
			})
		);
		expect(foreign.status).toBe(404);
	});

	it('signs a device out by deleting its sessions and closing its connections', async () => {
		const targetSend = vi.fn();
		const otherSend = vi.fn();
		hub.register({ userId: USER_ID, deviceId: 'd-other', send: targetSend });
		hub.register({ userId: USER_ID, deviceId: 'd-current', send: otherSend });
		const res = await SIGN_OUT(
			event('POST', 'http://localhost/api/devices/d-other/sign-out', {
				deviceKey: CURRENT_KEY,
				params: { id: 'd-other' }
			})
		);
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ success: true, revoked: 1 });
		const remaining = testDb.db
			.select({ id: session.id })
			.from(session)
			.all()
			.map((r) => r.id);
		expect(remaining).not.toContain('s-other');
		expect(remaining).toContain('s-current');
		expect(hub.isOnline('d-other')).toBe(false);
		expect(hub.isOnline('d-current')).toBe(true);
		expect(otherSend).toHaveBeenCalled();

		const foreign = await SIGN_OUT(
			event('POST', 'http://localhost/api/devices/d-foreign/sign-out', {
				deviceKey: CURRENT_KEY,
				params: { id: 'd-foreign' }
			})
		);
		expect(foreign.status).toBe(404);
	});

	it('refuses to delete the current device but deletes another own device and its sessions', async () => {
		const current = await DELETE(
			event('DELETE', 'http://localhost/api/devices/d-current', {
				deviceKey: CURRENT_KEY,
				params: { id: 'd-current' }
			})
		);
		expect(current.status).toBe(409);
		expect(((await current.json()) as { code: string }).code).toBe('DEVICE_CURRENT');

		const foreign = await DELETE(
			event('DELETE', 'http://localhost/api/devices/d-foreign', {
				deviceKey: CURRENT_KEY,
				params: { id: 'd-foreign' }
			})
		);
		expect(foreign.status).toBe(404);

		hub.register({ userId: USER_ID, deviceId: 'd-other', send: () => {} });
		const removed = await DELETE(
			event('DELETE', 'http://localhost/api/devices/d-other', {
				deviceKey: CURRENT_KEY,
				params: { id: 'd-other' }
			})
		);
		expect(removed.status).toBe(200);
		expect(await removed.json()).toEqual({ success: true, revoked: 1 });
		expect(
			testDb.db
				.select()
				.from(devices)
				.all()
				.some((row) => row.id === 'd-other')
		).toBe(false);
		expect(hub.isOnline('d-other')).toBe(false);
	});
});
