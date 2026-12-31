import type { RequestHandler } from './$types';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { requireArrCompatEnabled } from '#lib/server/arr/requireArrCompatEnabled.js';
import { buildHistory, parseHistoryQuery } from '#lib/server/arr/history.js';

/**
 * GET /api/radarr/api/v3/history
 * The download history, one page at a time.
 */
export const GET: RequestHandler = async (event) => {
	const disabledError = requireArrCompatEnabled();
	if (disabledError) return disabledError;

	const authError = requireAdmin(event);
	if (authError) return authError;

	return Response.json(await buildHistory('Radarr', parseHistoryQuery('Radarr', event.url)));
};
