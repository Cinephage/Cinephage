import { error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { requireArrCompatEnabled } from '#lib/server/arr/requireArrCompatEnabled.js';
import { buildEpisodeFilesForSeries } from '#lib/server/arr/episodes.js';

/** GET /api/sonarr/api/v3/episodefile?seriesId=... - every file of a series. */
export const GET: RequestHandler = async (event) => {
	const disabledError = requireArrCompatEnabled();
	if (disabledError) return disabledError;

	const authError = requireAdmin(event);
	if (authError) return authError;

	const seriesId = Number.parseInt(event.url.searchParams.get('seriesId') ?? '', 10);
	if (Number.isNaN(seriesId)) error(400, 'seriesId is required');

	return Response.json(await buildEpisodeFilesForSeries(seriesId));
};
