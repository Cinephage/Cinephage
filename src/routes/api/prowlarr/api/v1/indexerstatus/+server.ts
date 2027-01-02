import type { RequestHandler } from './$types';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { requireArrCompatEnabled } from '#lib/server/arr/requireArrCompatEnabled.js';
import { listIndexerStatuses } from '#lib/server/arr/prowlarr/indexers.js';

/**
 * GET /api/prowlarr/api/v1/indexerstatus
 * The indexers left alone for a while after failures, and until when.
 */
export const GET: RequestHandler = async (event) => {
	const disabledError = requireArrCompatEnabled();
	if (disabledError) return disabledError;

	const authError = requireAdmin(event);
	if (authError) return authError;

	return Response.json(await listIndexerStatuses());
};
