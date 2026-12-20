import { error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { requireArrCompatEnabled } from '#lib/server/arr/requireArrCompatEnabled.js';
import { bulkUpdateSeriesFromArr, bulkDeleteSeriesFromArr } from '#lib/server/arr/libraryWrite.js';
import { withForwardedApiKey } from '#lib/server/arr/internalFetch.js';

/** PUT /api/sonarr/api/v3/series/editor - bulk edit (monitored, qualityProfileId). */
export const PUT: RequestHandler = async (event) => {
	const disabledError = requireArrCompatEnabled();
	if (disabledError) return disabledError;

	const authError = requireAdmin(event);
	if (authError) return authError;

	const body = await event.request.json().catch(() => ({}));
	const seriesIds = Array.isArray(body?.seriesIds)
		? body.seriesIds.filter((value: unknown): value is number => Number.isInteger(value))
		: [];
	if (seriesIds.length === 0) error(400, 'seriesIds is required');

	const result = await bulkUpdateSeriesFromArr(withForwardedApiKey(event), seriesIds, body);
	return Response.json(result.body, { status: result.status });
};

/** DELETE /api/sonarr/api/v3/series/editor?deleteFiles=true - bulk delete. */
export const DELETE: RequestHandler = async (event) => {
	const disabledError = requireArrCompatEnabled();
	if (disabledError) return disabledError;

	const authError = requireAdmin(event);
	if (authError) return authError;

	const body = await event.request.json().catch(() => ({}));
	const seriesIds = Array.isArray(body?.seriesIds)
		? body.seriesIds.filter((value: unknown): value is number => Number.isInteger(value))
		: [];
	if (seriesIds.length === 0) error(400, 'seriesIds is required');

	const deleteFiles = body?.deleteFiles === true;
	const result = await bulkDeleteSeriesFromArr(withForwardedApiKey(event), seriesIds, {
		deleteFiles
	});
	return Response.json(result.body, { status: result.status });
};
