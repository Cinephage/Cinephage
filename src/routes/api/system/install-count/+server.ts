import { z } from 'zod';
import type { RequestHandler } from './$types';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { parseBody } from '#lib/server/api/validate.js';
import {
	getInstallCountStatus,
	setInstallCountEnabled,
	setInstallCountOmitted
} from '#lib/server/install-count/InstallCountService.js';
import { TELEMETRY_OMITTABLE_FIELDS } from '#lib/shared/install-count.js';

const answerSchema = z
	.object({
		enabled: z.boolean().optional(),
		omitted: z.array(z.enum(TELEMETRY_OMITTABLE_FIELDS)).optional()
	})
	.refine((body) => body.enabled !== undefined || body.omitted !== undefined, {
		message: 'Nothing to update'
	});

/**
 * GET /api/system/install-count
 * The answer and the message the next report would contain.
 */
export const GET: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;

	return Response.json({ success: true, status: await getInstallCountStatus() });
};

/**
 * PUT /api/system/install-count
 * Agree to the weekly telemetry, refuse it, or choose which optional rows to
 * leave out. Returns the fresh status for the settings preview.
 */
export const PUT: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;

	const body = await parseBody(event.request, answerSchema);
	if (body.enabled !== undefined) await setInstallCountEnabled(body.enabled);
	if (body.omitted !== undefined) await setInstallCountOmitted(body.omitted);
	return Response.json({ success: true, status: await getInstallCountStatus() });
};
