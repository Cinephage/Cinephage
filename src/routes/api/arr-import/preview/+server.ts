import type { RequestHandler } from './$types.js';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { parseBody } from '#lib/server/api/validate.js';
import { getArrImportService } from '#lib/server/arr-import/ArrImportService.js';
import { arrConnectionSchema } from '#lib/shared/arr-import.js';

/**
 * POST /api/arr-import/preview
 * What a Radarr or a Sonarr has, and what of it can come here. Changes nothing.
 */
export const POST: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;

	const connection = await parseBody(event.request, arrConnectionSchema);
	return Response.json({ success: true, preview: await getArrImportService().preview(connection) });
};
