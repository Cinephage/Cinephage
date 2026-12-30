import type { RequestHandler } from './$types';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { requireArrCompatEnabled } from '#lib/server/arr/requireArrCompatEnabled.js';
import { buildQueueStatus } from '#lib/server/arr/queueStatus.js';

/**
 * GET /api/radarr/api/v3/queue/status
 * How many downloads are in the queue, and whether any has a problem.
 */
export const GET: RequestHandler = async (event) => {
	const disabledError = requireArrCompatEnabled();
	if (disabledError) return disabledError;

	const authError = requireAdmin(event);
	if (authError) return authError;

	return Response.json(await buildQueueStatus('movie'));
};
