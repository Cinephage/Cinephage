import { error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { requireArrCompatEnabled } from '#lib/server/arr/requireArrCompatEnabled.js';
import { bulkUpdateMoviesFromArr, bulkDeleteMoviesFromArr } from '#lib/server/arr/libraryWrite.js';
import { withForwardedApiKey } from '#lib/server/arr/internalFetch.js';

/** PUT /api/radarr/api/v3/movie/editor - bulk edit (monitored, qualityProfileId). */
export const PUT: RequestHandler = async (event) => {
	const disabledError = requireArrCompatEnabled();
	if (disabledError) return disabledError;

	const authError = requireAdmin(event);
	if (authError) return authError;

	const body = await event.request.json().catch(() => ({}));
	const movieIds = Array.isArray(body?.movieIds)
		? body.movieIds.filter((value: unknown): value is number => Number.isInteger(value))
		: [];
	if (movieIds.length === 0) error(400, 'movieIds is required');

	const result = await bulkUpdateMoviesFromArr(withForwardedApiKey(event), movieIds, body);
	return Response.json(result.body, { status: result.status });
};

/** DELETE /api/radarr/api/v3/movie/editor?deleteFiles=true - bulk delete. */
export const DELETE: RequestHandler = async (event) => {
	const disabledError = requireArrCompatEnabled();
	if (disabledError) return disabledError;

	const authError = requireAdmin(event);
	if (authError) return authError;

	const body = await event.request.json().catch(() => ({}));
	const movieIds = Array.isArray(body?.movieIds)
		? body.movieIds.filter((value: unknown): value is number => Number.isInteger(value))
		: [];
	if (movieIds.length === 0) error(400, 'movieIds is required');

	const deleteFiles = body?.deleteFiles === true;
	const result = await bulkDeleteMoviesFromArr(withForwardedApiKey(event), movieIds, {
		deleteFiles
	});
	return Response.json(result.body, { status: result.status });
};
