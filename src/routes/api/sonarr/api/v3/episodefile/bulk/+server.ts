import { error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { requireArrCompatEnabled } from '#lib/server/arr/requireArrCompatEnabled.js';
import { deleteFilesFromArr } from '#lib/server/arr/fileWrite.js';
import { withForwardedApiKey } from '#lib/server/arr/internalFetch.js';

/** DELETE /api/sonarr/api/v3/episodefile/bulk - body: { episodeFileIds: [...] } */
export const DELETE: RequestHandler = async (event) => {
	const disabledError = requireArrCompatEnabled();
	if (disabledError) return disabledError;

	const authError = requireAdmin(event);
	if (authError) return authError;

	const body = await event.request.json().catch(() => ({}));
	const ids: unknown = body?.episodeFileIds;
	if (!Array.isArray(ids) || ids.length === 0 || !ids.every(Number.isInteger)) {
		error(400, 'episodeFileIds is required');
	}

	const result = await deleteFilesFromArr(withForwardedApiKey(event), 'Sonarr', ids);
	return Response.json(result.body, { status: result.status });
};
