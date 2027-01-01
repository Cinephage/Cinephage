import type { RequestHandler } from './$types';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { requireArrCompatEnabled } from '#lib/server/arr/requireArrCompatEnabled.js';

/**
 * GET /api/prowlarr/api
 * The API versions a Prowlarr client can use.
 */
export const GET: RequestHandler = (event) => {
	const disabledError = requireArrCompatEnabled();
	if (disabledError) return disabledError;

	const authError = requireAdmin(event);
	if (authError) return authError;

	return Response.json({ current: 'v1', deprecated: [] });
};
