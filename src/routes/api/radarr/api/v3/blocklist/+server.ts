import type { RequestHandler } from './$types';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { requireArrCompatEnabled } from '#lib/server/arr/requireArrCompatEnabled.js';
import { buildBlocklist } from '#lib/server/arr/blocklist.js';

/**
 * GET /api/radarr/api/v3/blocklist
 * The blocklist, one page at a time.
 */
export const GET: RequestHandler = async (event) => {
	const disabledError = requireArrCompatEnabled();
	if (disabledError) return disabledError;

	const authError = requireAdmin(event);
	if (authError) return authError;

	const { url } = event;
	const page = Number.parseInt(url.searchParams.get('page') ?? '1', 10) || 1;
	const pageSize = Number.parseInt(url.searchParams.get('pageSize') ?? '10', 10) || 10;
	const sortKey = url.searchParams.get('sortKey');
	const sortDirection = url.searchParams.get('sortDirection') ?? 'default';

	return Response.json(await buildBlocklist('Radarr', { page, pageSize, sortKey, sortDirection }));
};
