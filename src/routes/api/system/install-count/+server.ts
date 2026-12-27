import { z } from 'zod';
import type { RequestHandler } from './$types';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { parseBody } from '#lib/server/api/validate.js';
import {
	getInstallCountStatus,
	setInstallCountEnabled
} from '#lib/server/install-count/InstallCountService.js';

const answerSchema = z.object({ enabled: z.boolean() });

/**
 * PUT /api/system/install-count
 * Agree to the weekly telemetry, or refuse it. Returns the fresh status so the
 * settings preview and switches reflect the change.
 */
export const PUT: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;

	const { enabled } = await parseBody(event.request, answerSchema);
	await setInstallCountEnabled(enabled);
	return Response.json({ success: true, status: await getInstallCountStatus() });
};
