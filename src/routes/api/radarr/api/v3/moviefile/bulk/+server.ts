import { error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { requireArrCompatEnabled } from '#lib/server/arr/requireArrCompatEnabled.js';
import { deleteFilesFromArr } from '#lib/server/arr/fileWrite.js';
import { withForwardedApiKey } from '#lib/server/arr/internalFetch.js';

/** DELETE /api/radarr/api/v3/moviefile/bulk - body: { movieFileIds: [...] } */
export const DELETE: RequestHandler = async (event) => {
	const disabledError = requireArrCompatEnabled();
	if (disabledError) return disabledError;

	const authError = requireAdmin(event);
	if (authError) return authError;

	const body = await event.request.json().catch(() => ({}));
	const ids: unknown = body?.movieFileIds;
	if (!Array.isArray(ids) || ids.length === 0 || !ids.every(Number.isInteger)) {
		error(400, 'movieFileIds is required');
	}

	const result = await deleteFilesFromArr(withForwardedApiKey(event), 'Radarr', ids);
	return Response.json(result.body, { status: result.status });
};
