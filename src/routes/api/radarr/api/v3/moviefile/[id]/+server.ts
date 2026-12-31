import { error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { requireArrCompatEnabled } from '#lib/server/arr/requireArrCompatEnabled.js';
import { buildMovieFileByArrId } from '#lib/server/arr/movies.js';
import { deleteFilesFromArr } from '#lib/server/arr/fileWrite.js';
import { withForwardedApiKey } from '#lib/server/arr/internalFetch.js';

/**
 * GET /api/radarr/api/v3/moviefile/{id}
 * One movie file.
 */
export const GET: RequestHandler = async (event) => {
	const disabledError = requireArrCompatEnabled();
	if (disabledError) return disabledError;

	const authError = requireAdmin(event);
	if (authError) return authError;

	const id = Number.parseInt(event.params.id, 10);
	if (Number.isNaN(id)) error(400, 'Invalid movie file id');

	const file = await buildMovieFileByArrId(id);
	if (!file) error(404, 'Movie file not found');

	return Response.json(file);
};

/** DELETE /api/radarr/api/v3/moviefile/{id} - delete the file from disk and library. */
export const DELETE: RequestHandler = async (event) => {
	const disabledError = requireArrCompatEnabled();
	if (disabledError) return disabledError;

	const authError = requireAdmin(event);
	if (authError) return authError;

	const id = Number.parseInt(event.params.id, 10);
	if (Number.isNaN(id)) error(400, 'Invalid movie file id');

	const result = await deleteFilesFromArr(withForwardedApiKey(event), 'Radarr', [id]);
	return Response.json(result.body, { status: result.status });
};
