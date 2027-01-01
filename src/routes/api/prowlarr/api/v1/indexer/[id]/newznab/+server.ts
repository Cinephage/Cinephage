import type { RequestHandler } from './$types';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { requireArrCompatEnabled } from '#lib/server/arr/requireArrCompatEnabled.js';
import { serverOrigin } from '#lib/server/arr/prowlarr/links.js';
import { handleNewznab } from '#lib/server/arr/prowlarr/newznab.js';

/**
 * GET /api/prowlarr/api/v1/indexer/[id]/newznab?t=search&q=...&cat=...
 * The Torznab or Newznab feed of one indexer: its capabilities, or a text search.
 */
export const GET: RequestHandler = async (event) => {
	const disabledError = requireArrCompatEnabled();
	if (disabledError) return disabledError;

	const authError = requireAdmin(event);
	if (authError) return authError;

	return handleNewznab(
		Number(event.params.id),
		event.url.searchParams,
		serverOrigin(event),
		event.locals.apiKey
	);
};
