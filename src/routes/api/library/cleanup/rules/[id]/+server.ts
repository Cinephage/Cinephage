import type { RequestHandler } from './$types.js';
import { z } from 'zod';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { parseBody } from '#lib/server/api/validate.js';
import { getCleanupService } from '#lib/server/cleanup/CleanupService.js';
import { cleanupRuleSchema } from '#lib/shared/cleanup.js';

/**
 * PUT /api/library/cleanup/rules/[id]
 * Changes a rule. Changing which titles it matches turns it off.
 */
export const PUT: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;

	const input = await parseBody(event.request, cleanupRuleSchema);
	return Response.json({
		success: true,
		rule: getCleanupService().updateRule(event.params.id, input)
	});
};

/**
 * PATCH /api/library/cleanup/rules/[id]
 * Turns a rule on or off. Off, it lets go of what it announced.
 */
export const PATCH: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;

	const { enabled } = await parseBody(event.request, z.object({ enabled: z.boolean() }));
	return Response.json({
		success: true,
		rule: getCleanupService().setEnabled(event.params.id, enabled)
	});
};

/** DELETE /api/library/cleanup/rules/[id] */
export const DELETE: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;

	getCleanupService().deleteRule(event.params.id);
	return Response.json({ success: true });
};
