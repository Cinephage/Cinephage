import type { RequestHandler } from './$types';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { parseBody } from '#lib/server/api/validate.js';
import {
	getLowDiskThresholdGb,
	setLowDiskThresholdGb
} from '#lib/server/notifications/core/disk-space.js';
import { notificationSettingsSchema } from '#lib/validation/schemas.js';

/**
 * GET /api/notifications/settings
 * Global notification settings: the low disk space threshold (GB, 0 = off).
 */
export const GET: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;

	return Response.json({ lowDiskThresholdGb: await getLowDiskThresholdGb() });
};

/** PUT /api/notifications/settings */
export const PUT: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;

	const body = await parseBody(event.request, notificationSettingsSchema);
	await setLowDiskThresholdGb(body.lowDiskThresholdGb);
	return Response.json({ lowDiskThresholdGb: body.lowDiskThresholdGb });
};
