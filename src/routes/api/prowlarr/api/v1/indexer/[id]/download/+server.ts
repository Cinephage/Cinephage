import type { RequestHandler } from './$types';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { requireArrCompatEnabled } from '#lib/server/arr/requireArrCompatEnabled.js';
import { handleDownload } from '#lib/server/arr/prowlarr/download.js';

/**
 * GET /api/prowlarr/api/v1/indexer/[id]/download?link=...&file=...
 * The torrent or NZB file behind the link of a search result.
 */
export const GET: RequestHandler = async (event) => {
	const disabledError = requireArrCompatEnabled();
	if (disabledError) return disabledError;

	const authError = requireAdmin(event);
	if (authError) return authError;

	return handleDownload(Number(event.params.id), event.url.searchParams);
};
