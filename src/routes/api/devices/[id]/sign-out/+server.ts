/**
 * POST /api/devices/{id}/sign-out - delete that device's auth sessions and drop its connections.
 */

import type { RequestHandler } from './$types.js';
import { and, eq } from 'drizzle-orm';
import { requireAuth } from '#lib/server/auth/authorization.js';
import { db } from '#lib/server/db/index.js';
import { session as sessionTable } from '#lib/server/db/schema.js';
import { broadcastDevices, getOwnedDevice, requireDevice } from '#lib/server/devices/service.js';
import { hub } from '#lib/server/realtime/hub.js';
import { getPlaybackContextService } from '#lib/server/playback/context/index.js';

export const POST: RequestHandler = async (event) => {
	const authError = requireAuth(event);
	if (authError) return authError;

	const resolved = await requireDevice(event);
	if ('response' in resolved) return resolved.response;

	const userId = event.locals.user!.id;
	const existing = await getOwnedDevice(userId, event.params.id);
	if (!existing) {
		return Response.json({ error: 'Device not found', code: 'NOT_FOUND' }, { status: 404 });
	}

	const rows = db
		.delete(sessionTable)
		.where(and(eq(sessionTable.userId, userId), eq(sessionTable.deviceId, existing.id)))
		.returning({ id: sessionTable.id })
		.all();
	hub.closeDevice(existing.id);
	if (!hub.isOnline(existing.id)) {
		getPlaybackContextService().deviceOffline(existing.id);
	}
	await broadcastDevices(userId);
	return Response.json({ success: true, revoked: rows.length });
};
