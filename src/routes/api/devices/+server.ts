/** GET /api/devices - the signed-in user's own devices (current first, then online). */

import type { RequestHandler } from './$types.js';
import { requireAuth } from '#lib/server/auth/authorization.js';
import { pruneExpiredAuthSessionsForUser } from '#lib/server/auth/session-maintenance.js';
import { listDeviceViews, requireDevice } from '#lib/server/devices/service.js';

export const GET: RequestHandler = async (event) => {
	const authError = requireAuth(event);
	if (authError) return authError;

	const resolved = await requireDevice(event);
	if ('response' in resolved) return resolved.response;

	const userId = event.locals.user!.id;
	pruneExpiredAuthSessionsForUser(userId);
	const devices = await listDeviceViews(userId, resolved.device.id);
	return Response.json({ devices });
};
