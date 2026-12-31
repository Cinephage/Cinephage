import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	createTestDb,
	destroyTestDb,
	clearTestDb,
	type TestDatabase
} from '../../../test/db-helper.js';
import { devices, session, user } from '#lib/server/db/schema.js';
import { hub } from '../realtime/hub.js';
import { describeUserAgent } from './service.js';

const testDb: TestDatabase = createTestDb();

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	}
}));

const { resolveDevice: resolve, listDeviceViews: listViews } = await import('./service.js');

const NOW = '2026-12-30T12:00:00.000Z';

function makeEvent(
	headers: Record<string, string>,
	options: { userId?: string; sessionId?: string; apiKey?: boolean } = {}
) {
	const request = new Request('http://localhost/api/devices', { headers });
	const locals: Record<string, unknown> = {
		user: options.userId ? { id: options.userId, role: 'user', displayUsername: 'Name' } : null,
		session: options.sessionId ? { id: options.sessionId } : null,
		apiKey: options.apiKey ? 'key' : null
	};
	return {
		request,
		url: new URL(request.url),
		locals
	} as never;
}

beforeEach(() => {
	vi.useRealTimers();
	clearTestDb(testDb);
	hub.reset();
	testDb.db.delete(devices).run();
	testDb.db.delete(session).run();
	testDb.db.delete(user).run();
	testDb.db
		.insert(user)
		.values([
			{
				id: 'u1',
				email: 'u1@test.local',
				username: 'u1',
				role: 'user',
				createdAt: NOW,
				updatedAt: NOW
			},
			{
				id: 'u2',
				email: 'u2@test.local',
				username: 'u2',
				role: 'user',
				createdAt: NOW,
				updatedAt: NOW
			}
		])
		.run();
	testDb.db
		.insert(session)
		.values({
			id: 's1',
			userId: 'u1',
			token: 't1',
			expiresAt: '2099-01-01T00:00:00.000Z',
			createdAt: NOW,
			updatedAt: NOW,
			deviceId: null
		})
		.run();
});

afterAll(() => {
	destroyTestDb(testDb);
});

describe('device resolution', () => {
	it('creates a device from the header with user-agent defaults and stamps session.deviceId', async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date(NOW));
		const event = makeEvent(
			{
				'x-cinephage-device': 'device-key-1234',
				'user-agent': 'Mozilla/5.0 (Web0S; Linux/SmartTV) AppleWebKit/537.36'
			},
			{ userId: 'u1', sessionId: 's1' }
		);

		const row = await resolve(event);
		expect(row).toMatchObject({
			userId: 'u1',
			deviceKey: 'device-key-1234',
			name: 'LG webOS TV',
			type: 'tv',
			platform: 'webos',
			createdAt: NOW,
			lastSeenAt: NOW
		});
		const storedSession = testDb.db.select().from(session).all()[0];
		expect(storedSession.deviceId).toBe(row!.id);

		// A second call inside the 60 s window reuses the row without touching lastSeenAt.
		vi.setSystemTime(new Date(Date.parse(NOW) + 30_000));
		const again = await resolve(
			makeEvent({ 'x-cinephage-device': 'device-key-1234' }, { userId: 'u1' })
		);
		expect(again!.id).toBe(row!.id);
		expect(again!.lastSeenAt).toBe(NOW);

		// After 60 s the touch happens.
		vi.setSystemTime(new Date(Date.parse(NOW) + 61_000));
		const later = await resolve(
			makeEvent({ 'x-cinephage-device': 'device-key-1234' }, { userId: 'u1' })
		);
		expect(later!.lastSeenAt).toBe(new Date(Date.parse(NOW) + 61_000).toISOString());
		vi.useRealTimers();
	});

	it('rejects missing and invalid device keys and never invents a device for an API key request', async () => {
		expect(await resolve(makeEvent({}, { userId: 'u1' }))).toBeNull();
		expect(
			await resolve(makeEvent({ 'x-cinephage-device': 'short' }, { userId: 'u1' }))
		).toBeNull();
		expect(
			await resolve(makeEvent({ 'x-cinephage-device': 'bad key with spaces' }, { userId: 'u1' }))
		).toBeNull();
		expect(await resolve(makeEvent({}, { userId: 'u1', apiKey: true }))).toBeNull();
		expect(testDb.db.select().from(devices).all()).toHaveLength(0);
	});

	it('classifies common user agents', () => {
		expect(describeUserAgent('Mozilla/5.0 (Linux; Android 12; BRAVIA 4K GB)')).toMatchObject({
			name: 'Android TV',
			type: 'tv'
		});
		expect(describeUserAgent('Mozilla/5.0 (Linux; Android 14; Pixel 8) Mobile')).toMatchObject({
			name: 'Android phone',
			type: 'phone',
			platform: 'android'
		});
		expect(describeUserAgent('Mozilla/5.0 (iPad; CPU OS 17_0)')).toMatchObject({
			name: 'Tablet',
			type: 'tablet',
			platform: 'ios'
		});
		expect(describeUserAgent('Mozilla/5.0 (X11; Linux x86_64) Firefox/140.0')).toMatchObject({
			name: 'Web browser',
			type: 'web',
			platform: 'web'
		});
	});

	it('lists own devices current first, then online, then last seen', async () => {
		const u1 = testDb.db
			.insert(devices)
			.values([
				{
					id: 'd-old',
					userId: 'u1',
					deviceKey: 'key-old-1234',
					name: 'Old',
					type: 'web',
					platform: 'web',
					appVersion: null,
					createdAt: NOW,
					lastSeenAt: '2026-01-01T00:00:00.000Z'
				},
				{
					id: 'd-new',
					userId: 'u1',
					deviceKey: 'key-new-1234',
					name: 'New',
					type: 'web',
					platform: 'web',
					appVersion: null,
					createdAt: NOW,
					lastSeenAt: '2026-02-01T00:00:00.000Z'
				},
				{
					id: 'd-online',
					userId: 'u1',
					deviceKey: 'key-on-1234',
					name: 'Online',
					type: 'tv',
					platform: 'webos',
					appVersion: null,
					createdAt: NOW,
					lastSeenAt: '2025-01-01T00:00:00.000Z'
				},
				{
					id: 'd-other',
					userId: 'u2',
					deviceKey: 'key-other-1234',
					name: 'Other',
					type: 'web',
					platform: 'web',
					appVersion: null,
					createdAt: NOW,
					lastSeenAt: NOW
				}
			])
			.run();
		expect(u1.changes).toBe(4);
		hub.register({ userId: 'u1', deviceId: 'd-online', send: () => {} });

		const views = await listViews('u1', 'd-old');
		expect(views.map((view) => view.id)).toEqual(['d-old', 'd-online', 'd-new']);
		expect(views[0].current).toBe(true);
		expect(views[1].online).toBe(true);
		expect(views.find((view) => view.id === 'd-other')).toBeUndefined();
	});
});
