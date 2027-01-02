import type { RequestHandler } from './$types';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { requireArrCompatEnabled } from '#lib/server/arr/requireArrCompatEnabled.js';
import { findExternalIndexer, toIndexerResource } from '#lib/server/arr/prowlarr/indexers.js';

/**
 * GET /api/prowlarr/api/v1/indexer/[id]
 * One indexer, by its number.
 */
export const GET: RequestHandler = async (event) => {
	const disabledError = requireArrCompatEnabled();
	if (disabledError) return disabledError;

	const authError = requireAdmin(event);
	if (authError) return authError;

	const indexer = await findExternalIndexer(Number(event.params.id));
	if (!indexer) return Response.json({ message: 'NotFound' }, { status: 404 });
	return Response.json(await toIndexerResource(indexer));
};
