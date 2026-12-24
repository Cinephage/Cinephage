import type { RequestHandler } from './$types.js';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { parseBody } from '#lib/server/api/validate.js';
import { getCleanupService } from '#lib/server/cleanup/CleanupService.js';
import { cleanupRuleSchema } from '#lib/shared/cleanup.js';

/**
 * POST /api/library/cleanup/rules
 * Adds a rule. It stays off until it is turned on.
 */
export const POST: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;

	const input = await parseBody(event.request, cleanupRuleSchema);
	return Response.json(
		{ success: true, rule: getCleanupService().createRule(input) },
		{ status: 201 }
	);
};
