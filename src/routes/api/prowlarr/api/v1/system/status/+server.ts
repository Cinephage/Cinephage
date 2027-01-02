import type { RequestHandler } from './$types';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { requireArrCompatEnabled } from '#lib/server/arr/requireArrCompatEnabled.js';
import { buildSystemStatus } from '#lib/server/arr/systemStatus.js';

/**
 * GET /api/prowlarr/api/v1/system/status
 * What a Prowlarr client reads to check its connection.
 */
export const GET: RequestHandler = (event) => {
	const disabledError = requireArrCompatEnabled();
	if (disabledError) return disabledError;

	const authError = requireAdmin(event);
	if (authError) return authError;

	return Response.json(buildSystemStatus('Prowlarr'));
};
