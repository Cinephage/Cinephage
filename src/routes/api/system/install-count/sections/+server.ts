import { z } from 'zod';
import type { RequestHandler } from './$types';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { parseBody } from '#lib/server/api/validate.js';
import {
	getInstallCountStatus,
	setInstallCountSections
} from '#lib/server/install-count/InstallCountService.js';

const sectionsSchema = z
	.object({
		users: z.boolean().optional(),
		libraries: z.boolean().optional(),
		catalog: z.boolean().optional(),
		features: z.boolean().optional(),
		activity: z.boolean().optional()
	})
	.strict()
	.refine((value) => Object.values(value).some((entry) => entry !== undefined), {
		message: 'Provide at least one telemetry section to change'
	});

/**
 * PUT /api/system/install-count/sections
 * Turn optional telemetry sections on or off. Returns the updated status so
 * the preview shows the exact report that would be sent.
 */
export const PUT: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;

	const sections = await parseBody(event.request, sectionsSchema);
	await setInstallCountSections(sections);
	return Response.json({ success: true, status: await getInstallCountStatus() });
};
