import { error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { requireArrCompatEnabled } from '#lib/server/arr/requireArrCompatEnabled.js';
import { removeQueueItemsFromArr } from '#lib/server/arr/queueWrite.js';
import { withForwardedApiKey } from '#lib/server/arr/internalFetch.js';

/**
 * DELETE /api/sonarr/api/v3/queue/bulk
 *
 * Bulk queue removal. Some clients (e.g. Decypharr's queue cleanup) only
 * ever call this, never the single-item delete, so without it every
 * cleanup pass 404s.
 */
export const DELETE: RequestHandler = async (event) => {
	const disabledError = requireArrCompatEnabled();
	if (disabledError) return disabledError;

	const authError = requireAdmin(event);
	if (authError) return authError;

	const body = await event.request.json().catch(() => ({}));
	const ids = Array.isArray(body?.ids)
		? body.ids.filter((value: unknown): value is number => Number.isInteger(value))
		: [];
	if (ids.length === 0) error(400, 'ids is required');

	const removeFromClient = event.url.searchParams.get('removeFromClient') !== 'false';
	const blocklist = event.url.searchParams.get('blocklist') === 'true';
	// skipRedownload: accepted for compatibility - Cinephage's own queue
	// removal never triggers an automatic replacement search, so there is
	// nothing extra to suppress here.

	await removeQueueItemsFromArr(withForwardedApiKey(event), ids, { removeFromClient, blocklist });

	return new Response(null, { status: 200 });
};
