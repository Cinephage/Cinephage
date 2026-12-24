import type { RequestHandler } from './$types.js';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { getCleanupService } from '#lib/server/cleanup/CleanupService.js';

/**
 * GET /api/library/cleanup
 * The cleanup rules, what they announced, what they deleted lately, and the
 * titles that are kept whatever the rules say.
 */
export const GET: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;

	return Response.json({ success: true, ...getCleanupService().overview() });
};
