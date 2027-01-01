import type { RequestHandler } from './$types';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { requireArrCompatEnabled } from '#lib/server/arr/requireArrCompatEnabled.js';
import { listExternalIndexers, toIndexerResource } from '#lib/server/arr/prowlarr/indexers.js';

/**
 * GET /api/prowlarr/api/v1/indexer
 * The torrent and Usenet indexers, without their credentials.
 */
export const GET: RequestHandler = async (event) => {
	const disabledError = requireArrCompatEnabled();
	if (disabledError) return disabledError;

	const authError = requireAdmin(event);
	if (authError) return authError;

	return Response.json(await Promise.all((await listExternalIndexers()).map(toIndexerResource)));
};
