import type { RequestHandler } from './$types';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { parseBody } from '#lib/server/api/validate.js';
import { getSetupOverview } from '#lib/server/setup/setup-overview.js';
import { saveSetupState, setupStateSchema } from '#lib/server/setup/setup-state.js';

/**
 * GET /api/setup
 * Where the setup assistant stands, and what it can propose.
 */
export const GET: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;

	return Response.json({ success: true, overview: await getSetupOverview() });
};

/**
 * PUT /api/setup
 * Remember the step the administrator reached, or that the assistant is done.
 */
export const PUT: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;

	await saveSetupState(await parseBody(event.request, setupStateSchema));
	return Response.json({ success: true });
};
