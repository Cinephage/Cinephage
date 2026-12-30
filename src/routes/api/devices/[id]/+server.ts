/**
 * PATCH  /api/devices/{id} - rename one of the caller's devices.
 * DELETE /api/devices/{id} - remove one of the caller's devices (not the current one).
 */

import type { RequestHandler } from './$types.js';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { requireAuth } from '#lib/server/auth/authorization.js';
import { db } from '#lib/server/db/index.js';
import { devices, session as sessionTable } from '#lib/server/db/schema.js';
import {
	broadcastDevices,
	getOwnedDevice,
	requireDevice,
	viewForDevice
} from '#lib/server/devices/service.js';
import { hub } from '#lib/server/realtime/hub.js';
import { getPlaybackContextService } from '#lib/server/playback/context/index.js';

const renameSchema = z.object({
	name: z.string().trim().min(1).max(60)
});

export const PATCH: RequestHandler = async (event) => {
	const authError = requireAuth(event);
	if (authError) return authError;

	const resolved = await requireDevice(event);
	if ('response' in resolved) return resolved.response;

	let rawBody: unknown;
	try {
		rawBody = await event.request.json();
	} catch {
		return Response.json({ error: 'Invalid JSON body', code: 'VALIDATION_ERROR' }, { status: 400 });
	}
	const parsed = renameSchema.safeParse(rawBody);
	if (!parsed.success) {
		return Response.json(
			{ error: 'Invalid device name', code: 'VALIDATION_ERROR' },
			{ status: 400 }
		);
	}

	const userId = event.locals.user!.id;
	const existing = await getOwnedDevice(userId, event.params.id);
	if (!existing) {
		return Response.json({ error: 'Device not found', code: 'NOT_FOUND' }, { status: 404 });
	}

	db.update(devices)
		.set({ name: parsed.data.name })
		.where(and(eq(devices.id, existing.id), eq(devices.userId, userId)))
		.run();

	const updated = { ...existing, name: parsed.data.name };
	await broadcastDevices(userId);
	return Response.json({ device: viewForDevice(updated, resolved.device.id) });
};

export const DELETE: RequestHandler = async (event) => {
	const authError = requireAuth(event);
	if (authError) return authError;

	const resolved = await requireDevice(event);
	if ('response' in resolved) return resolved.response;

	const userId = event.locals.user!.id;
	const existing = await getOwnedDevice(userId, event.params.id);
	if (!existing) {
		return Response.json({ error: 'Device not found', code: 'NOT_FOUND' }, { status: 404 });
	}
	if (existing.id === resolved.device.id) {
		return Response.json(
			{ error: 'Cannot remove the current device', code: 'DEVICE_CURRENT' },
			{ status: 409 }
		);
	}

	const revokedRows = db
		.delete(sessionTable)
		.where(and(eq(sessionTable.userId, userId), eq(sessionTable.deviceId, existing.id)))
		.returning({ id: sessionTable.id })
		.all();
	hub.closeDevice(existing.id);
	if (!hub.isOnline(existing.id)) {
		getPlaybackContextService().deviceOffline(existing.id);
	}
	db.delete(devices)
		.where(and(eq(devices.id, existing.id), eq(devices.userId, userId)))
		.run();
	await broadcastDevices(userId);
	return Response.json({ success: true, revoked: revokedRows.length });
};
