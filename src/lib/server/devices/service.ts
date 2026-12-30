/** Device identity: client-generated device key, device row resolution and listing. */

import { randomUUID } from 'node:crypto';
import { and, eq, isNull } from 'drizzle-orm';
import type { RequestEvent } from '@sveltejs/kit';
import { db } from '#lib/server/db/index.js';
import { devices, session, type DeviceRecord } from '#lib/server/db/schema.js';
import { hub, type HubConnection } from '#lib/server/realtime/hub.js';

export const DEVICE_HEADER = 'x-cinephage-device';
export const APP_VERSION_HEADER = 'x-cinephage-app-version';
export const DEVICE_KEY_REGEX = /^[A-Za-z0-9_-]{8,64}$/;
const LAST_SEEN_TOUCH_MS = 60_000;

export interface DeviceView {
	id: string;
	name: string;
	type: string;
	platform: string | null;
	appVersion: string | null;
	lastSeenAt: string;
	online: boolean;
	current: boolean;
}

export interface DeviceDefaults {
	name: string;
	type: 'web' | 'tv' | 'phone' | 'tablet';
	platform: 'web' | 'webos' | 'android' | 'ios';
}

export function describeUserAgent(userAgent: string | null): DeviceDefaults {
	const ua = (userAgent ?? '').toLowerCase();
	if (/web0s|webos|lgtv/.test(ua)) {
		return { name: 'LG webOS TV', type: 'tv', platform: 'webos' };
	}
	if (
		/android\s*tv|google\s*tv|googletv|smarttv|smart-tv|bravia|\baft[a-z0-9]+\b|crkey|tizen|hbbtv|viera|netcast/.test(
			ua
		)
	) {
		return {
			name: 'Android TV',
			type: 'tv',
			platform: ua.includes('android') ? 'android' : 'web'
		};
	}
	if (ua.includes('ipad') || ua.includes('tablet')) {
		return {
			name: 'Tablet',
			type: 'tablet',
			platform: ua.includes('android') ? 'android' : ua.includes('ipad') ? 'ios' : 'web'
		};
	}
	if (ua.includes('android')) {
		return { name: 'Android phone', type: 'phone', platform: 'android' };
	}
	return { name: 'Web browser', type: 'web', platform: 'web' };
}

function requestedDeviceKey(event: RequestEvent, options: { allowQuery?: boolean }): string | null {
	const header = event.request.headers.get(DEVICE_HEADER)?.trim();
	if (header) return header;
	if (options.allowQuery && event.request.method.toUpperCase() === 'GET') {
		const query = event.url.searchParams.get('device')?.trim();
		if (query) return query;
	}
	return null;
}

export function isValidDeviceKey(key: string | null): key is string {
	return key !== null && DEVICE_KEY_REGEX.test(key);
}

/**
 * Resolves the request's device key into a devices row for locals.user.
 * Missing or invalid keys return null; routes that require a device answer 400.
 */
export async function resolveDevice(
	event: RequestEvent,
	options: { allowQuery?: boolean } = {}
): Promise<DeviceRecord | null> {
	const user = event.locals.user;
	if (!user) return null;

	const key = requestedDeviceKey(event, options);
	if (!isValidDeviceKey(key)) return null;

	const cached = event.locals.device;
	if (cached && cached.userId === user.id && cached.deviceKey === key) {
		return cached;
	}

	const nowMs = Date.now();
	const nowIso = new Date(nowMs).toISOString();
	const existing = db
		.select()
		.from(devices)
		.where(and(eq(devices.userId, user.id), eq(devices.deviceKey, key)))
		.get();

	let row: DeviceRecord;
	if (existing) {
		const lastSeenMs = Date.parse(existing.lastSeenAt);
		if (!Number.isFinite(lastSeenMs) || nowMs - lastSeenMs > LAST_SEEN_TOUCH_MS) {
			db.update(devices).set({ lastSeenAt: nowIso }).where(eq(devices.id, existing.id)).run();
			row = { ...existing, lastSeenAt: nowIso };
		} else {
			row = existing;
		}
	} else {
		const defaults = describeUserAgent(event.request.headers.get('user-agent'));
		const appVersion = event.request.headers.get(APP_VERSION_HEADER)?.trim().slice(0, 64) || null;
		row = {
			id: randomUUID(),
			userId: user.id,
			deviceKey: key,
			name: defaults.name,
			type: defaults.type,
			platform: defaults.platform,
			appVersion,
			createdAt: nowIso,
			lastSeenAt: nowIso
		};
		db.insert(devices).values(row).run();
	}

	const sessionId = event.locals.session?.id;
	if (sessionId) {
		db.update(session)
			.set({ deviceId: row.id })
			.where(and(eq(session.id, sessionId), isNull(session.deviceId)))
			.run();
	}

	event.locals.device = row;
	return row;
}

export function deviceRequiredResponse(): Response {
	return Response.json({ error: 'Device required', code: 'DEVICE_REQUIRED' }, { status: 400 });
}

export async function requireDevice(
	event: RequestEvent,
	options: { allowQuery?: boolean } = {}
): Promise<{ device: DeviceRecord } | { response: Response }> {
	const device = await resolveDevice(event, options);
	if (!device) return { response: deviceRequiredResponse() };
	return { device };
}

export function viewForDevice(
	row: Pick<DeviceRecord, 'id' | 'name' | 'type' | 'platform' | 'appVersion' | 'lastSeenAt'>,
	currentDeviceId?: string
): DeviceView {
	return {
		id: row.id,
		name: row.name,
		type: row.type,
		platform: row.platform,
		appVersion: row.appVersion,
		lastSeenAt: row.lastSeenAt,
		online: hub.isOnline(row.id),
		current: row.id === currentDeviceId
	};
}

export function sortDeviceViews(views: DeviceView[]): DeviceView[] {
	return [...views].sort((a, b) => {
		if (a.current !== b.current) return a.current ? -1 : 1;
		if (a.online !== b.online) return a.online ? -1 : 1;
		const seen = b.lastSeenAt.localeCompare(a.lastSeenAt);
		if (seen !== 0) return seen;
		return a.name.localeCompare(b.name);
	});
}

export async function listDeviceViews(
	userId: string,
	currentDeviceId?: string
): Promise<DeviceView[]> {
	const rows = db.select().from(devices).where(eq(devices.userId, userId)).all();
	return sortDeviceViews(rows.map((row) => viewForDevice(row, currentDeviceId)));
}

export async function getOwnedDevice(
	userId: string,
	deviceId: string
): Promise<DeviceRecord | null> {
	const row = db
		.select()
		.from(devices)
		.where(and(eq(devices.id, deviceId), eq(devices.userId, userId)))
		.get();
	return row ?? null;
}

/** Sends each connection of the user its own device list (current differs per connection). */
export async function broadcastDevices(userId: string): Promise<void> {
	const base = await listDeviceViews(userId);
	hub.sendToUser(userId, 'devices', (connection: HubConnection) => ({
		devices: sortDeviceViews(
			base.map((view) => ({ ...view, current: view.id === connection.deviceId }))
		)
	}));
}
