import { error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { requireArrCompatEnabled } from '#lib/server/arr/requireArrCompatEnabled.js';
import { markHistoryFailedFromArr } from '#lib/server/arr/historyWrite.js';
import { withForwardedApiKey } from '#lib/server/arr/internalFetch.js';

/** POST /api/sonarr/api/v3/history/failed/{id} - blocklist the release and search again. */
export const POST: RequestHandler = async (event) => {
	const disabledError = requireArrCompatEnabled();
	if (disabledError) return disabledError;

	const authError = requireAdmin(event);
	if (authError) return authError;

	const id = Number.parseInt(event.params.id, 10);
	if (Number.isNaN(id)) error(400, 'Invalid history id');

	const result = await markHistoryFailedFromArr(withForwardedApiKey(event), 'Sonarr', id);
	return Response.json(result.body, { status: result.status });
};
