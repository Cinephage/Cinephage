import { error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { requireArrCompatEnabled } from '#lib/server/arr/requireArrCompatEnabled.js';
import { buildEpisodesByArrIds } from '#lib/server/arr/episodes.js';

/**
 * GET /api/sonarr/api/v3/episode/{id}
 * One episode.
 */
export const GET: RequestHandler = async (event) => {
	const disabledError = requireArrCompatEnabled();
	if (disabledError) return disabledError;

	const authError = requireAdmin(event);
	if (authError) return authError;

	const id = Number.parseInt(event.params.id, 10);
	if (Number.isNaN(id)) error(400, 'Invalid episode id');

	const [episode] = await buildEpisodesByArrIds([id]);
	if (!episode) error(404, 'Episode not found');

	return Response.json(episode);
};
