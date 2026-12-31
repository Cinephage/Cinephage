import type { RequestHandler } from './$types';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { runSetupChecks } from '#lib/server/setup/setup-checks.js';

/**
 * GET /api/setup/checks
 * Try everything that was set up, and say what still needs attention.
 */
export const GET: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;

	return Response.json({ success: true, checks: await runSetupChecks() });
};
