import { error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { requireArrCompatEnabled } from '#lib/server/arr/requireArrCompatEnabled.js';
import { buildDownloadClientByArrId } from '#lib/server/arr/downloadClients.js';

/**
 * GET /api/radarr/api/v3/downloadclient/{id}
 * One download client, without its password.
 */
export const GET: RequestHandler = async (event) => {
	const disabledError = requireArrCompatEnabled();
	if (disabledError) return disabledError;

	const authError = requireAdmin(event);
	if (authError) return authError;

	const id = Number.parseInt(event.params.id, 10);
	if (Number.isNaN(id)) error(400, 'Invalid download client id');

	const client = await buildDownloadClientByArrId(id, 'Radarr');
	if (!client) error(404, 'Download client not found');

	return Response.json(client);
};
