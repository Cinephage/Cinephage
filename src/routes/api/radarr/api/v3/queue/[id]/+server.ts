import { error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { requireArrCompatEnabled } from '#lib/server/arr/requireArrCompatEnabled.js';
import { deleteQueueItemFromArr } from '#lib/server/arr/queueWrite.js';
import { withForwardedApiKey } from '#lib/server/arr/internalFetch.js';

/**
 * DELETE /api/radarr/api/v3/queue/{id}?removeFromClient=&blocklist=&skipRedownload=
 * Remove a download from the queue, and from the client unless `removeFromClient=false`. With `blocklist=true` the release is not taken again.
 */
export const DELETE: RequestHandler = async (event) => {
	const disabledError = requireArrCompatEnabled();
	if (disabledError) return disabledError;

	const authError = requireAdmin(event);
	if (authError) return authError;

	const id = Number.parseInt(event.params.id, 10);
	if (Number.isNaN(id)) error(400, 'Invalid queue id');

	const { searchParams } = event.url;
	const result = await deleteQueueItemFromArr(withForwardedApiKey(event), 'Radarr', id, {
		removeFromClient: searchParams.get('removeFromClient') !== 'false',
		blocklist: searchParams.get('blocklist') === 'true',
		skipRedownload: searchParams.get('skipRedownload') === 'true'
	});
	return Response.json(result.body, { status: result.status });
};
