import { error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { requireArrCompatEnabled } from '#lib/server/arr/requireArrCompatEnabled.js';
import { buildEpisodeFileByArrId } from '#lib/server/arr/episodes.js';
import { deleteFilesFromArr } from '#lib/server/arr/fileWrite.js';
import { withForwardedApiKey } from '#lib/server/arr/internalFetch.js';

/**
 * GET /api/sonarr/api/v3/episodefile/{id}
 * One episode file.
 */
export const GET: RequestHandler = async (event) => {
	const disabledError = requireArrCompatEnabled();
	if (disabledError) return disabledError;

	const authError = requireAdmin(event);
	if (authError) return authError;

	const id = Number.parseInt(event.params.id, 10);
	if (Number.isNaN(id)) error(400, 'Invalid episode file id');

	const file = await buildEpisodeFileByArrId(id);
	if (!file) error(404, 'Episode file not found');

	return Response.json(file);
};

/** DELETE /api/sonarr/api/v3/episodefile/{id} - delete the file from disk and library. */
export const DELETE: RequestHandler = async (event) => {
	const disabledError = requireArrCompatEnabled();
	if (disabledError) return disabledError;

	const authError = requireAdmin(event);
	if (authError) return authError;

	const id = Number.parseInt(event.params.id, 10);
	if (Number.isNaN(id)) error(400, 'Invalid episode file id');

	const result = await deleteFilesFromArr(withForwardedApiKey(event), 'Sonarr', [id]);
	return Response.json(result.body, { status: result.status });
};
