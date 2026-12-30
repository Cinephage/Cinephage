import type { RequestHandler } from './$types';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { requireArrCompatEnabled } from '#lib/server/arr/requireArrCompatEnabled.js';
import { buildDownloadClientConfig } from '#lib/server/arr/downloadClients.js';

/**
 * GET /api/sonarr/api/v3/config/downloadclient
 * The download handling settings in the shape the client expects.
 */
export const GET: RequestHandler = async (event) => {
	const disabledError = requireArrCompatEnabled();
	if (disabledError) return disabledError;

	const authError = requireAdmin(event);
	if (authError) return authError;

	return Response.json(await buildDownloadClientConfig('Sonarr'));
};
